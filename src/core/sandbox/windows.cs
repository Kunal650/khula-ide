// Runs one command on Windows with less power than the person has.
//
// The command gets a "write-restricted" copy of the person's token. Windows then
// checks every write twice: once for the person, and once for a short list of
// identities, one of which (--sid) stands for this project alone. That identity
// may write to the project folder and to a folder for temporary files.
//
// What this does NOT do: it does not limit reading, and it does not limit the
// network. Both need an administrator, whom Khula never asks for.
//
// Built by scripts/windows-sandbox.mjs with the C# 5 compiler that is part of Windows.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

static class Program {
  const int FailedToStart = 125;

  static int Main(string[] args) {
    try {
      string sid = null, cwd = null, command = null;
      var write = new List<string>();
      var keep = new List<string>();
      for (int i = 1; i < args.Length; i++) {
        string value = i + 1 < args.Length ? args[i + 1] : null;
        if (value == null) throw new ArgumentException("Value missing after " + args[i]);
        switch (args[i++]) {
          case "--sid": sid = value; break;
          case "--cwd": cwd = value; break;
          case "--write": write.Add(value); break;
          case "--keep": keep.Add(value); break;
          case "--command": command = value; break;
          default: throw new ArgumentException("Unknown argument");
        }
      }
      var who = new SecurityIdentifier(sid);
      switch (args[0]) {
        case "grant": Grant(who, write, keep); return 0;
        case "forget":
          foreach (string path in write) Forget(who, path);
          foreach (string path in keep) Forget(who, path);
          return 0;
        case "run":
          Grant(who, write, keep);
          return Run(who, cwd, command);
        default: throw new ArgumentException("Unknown action");
      }
    } catch (Exception error) {
      Console.Error.WriteLine("The sandbox could not start: " + error.Message);
      return FailedToStart;
    }
  }

  // ------------------------------------------------------------ access lists

  static FileSystemSecurity Read(string path) {
    return Directory.Exists(path)
      ? (FileSystemSecurity)Directory.GetAccessControl(path, AccessControlSections.Access)
      : File.GetAccessControl(path, AccessControlSections.Access);
  }

  static void Save(string path, FileSystemSecurity security) {
    if (Directory.Exists(path)) Directory.SetAccessControl(path, (DirectorySecurity)security);
    else File.SetAccessControl(path, (FileSecurity)security);
  }

  static bool Has(FileSystemSecurity security, SecurityIdentifier who, AccessControlType type, FileSystemRights rights) {
    foreach (FileSystemAccessRule rule in security.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
      if (rule.IdentityReference.Equals(who) && rule.AccessControlType == type && (rule.FileSystemRights & rights) == rights) return true;
    }
    return false;
  }

  static void Ensure(string path, SecurityIdentifier who, FileSystemRights rights, AccessControlType type) {
    FileSystemSecurity security = Read(path);
    if (Has(security, who, type, rights)) return;
    InheritanceFlags inherit = Directory.Exists(path) ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit : InheritanceFlags.None;
    security.AddAccessRule(new FileSystemAccessRule(who, rights, inherit, PropagationFlags.None, type));
    Save(path, security);
  }

  // First what stays as it is: there must be no moment without that.
  static void Grant(SecurityIdentifier who, List<string> write, List<string> keep) {
    const FileSystemRights change = FileSystemRights.Write | FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles
      | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
    foreach (string path in keep) {
      if (Directory.Exists(path) || File.Exists(path)) Ensure(path, who, change, AccessControlType.Deny);
    }
    foreach (string path in write) Ensure(path, who, FileSystemRights.Modify, AccessControlType.Allow);
  }

  static void Forget(SecurityIdentifier who, string path) {
    if (!Directory.Exists(path) && !File.Exists(path)) return;
    FileSystemSecurity security = Read(path);
    security.PurgeAccessRules(who);
    Save(path, security);
  }

  // ------------------------------------------------------------- the command

  static int Run(SecurityIdentifier who, string cwd, string command) {
    IntPtr token = RestrictedToken(who);
    IntPtr job = MakeJob();
    var start = new STARTUPINFO();
    start.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    start.dwFlags = 0x100; // STARTF_USESTDHANDLES
    start.hStdInput = Inherited(-10);
    start.hStdOutput = Inherited(-11);
    start.hStdError = Inherited(-12);
    string shell = Path.Combine(Environment.SystemDirectory, "cmd.exe");
    // As Node starts a shell command.
    var line = new StringBuilder("\"" + shell + "\" /d /s /c \"" + command + "\"");
    PROCESS_INFORMATION process;
    const uint suspended = 0x4;
    Check(CreateProcessAsUser(token, shell, line, IntPtr.Zero, IntPtr.Zero, true, suspended, IntPtr.Zero, cwd, ref start, out process), "CreateProcessAsUser");
    if (!AssignProcessToJobObject(job, process.hProcess)) {
      int error = Marshal.GetLastWin32Error();
      TerminateProcess(process.hProcess, (uint)FailedToStart);
      throw new Win32Exception(error);
    }
    ResumeThread(process.hThread);
    WaitForSingleObject(process.hProcess, 0xFFFFFFFF);
    uint code;
    Check(GetExitCodeProcess(process.hProcess, out code), "GetExitCodeProcess");
    return unchecked((int)code); // The job ends with this process, and all in it with the job.
  }

  static IntPtr Inherited(int which) {
    IntPtr handle = GetStdHandle(which);
    if (handle != IntPtr.Zero && handle != new IntPtr(-1)) SetHandleInformation(handle, 1, 1);
    return handle;
  }

  static IntPtr RestrictedToken(SecurityIdentifier who) {
    IntPtr own;
    // assign primary, duplicate, query, adjust default
    Check(OpenProcessToken(GetCurrentProcess(), 0x1 | 0x2 | 0x8 | 0x80, out own), "OpenProcessToken");
    SecurityIdentifier logon = null, user;
    using (var me = WindowsIdentity.GetCurrent()) {
      user = me.User;
    }
    foreach (SecurityIdentifier group in Groups(own)) {
      if (group.Value.StartsWith("S-1-5-5-", StringComparison.Ordinal)) logon = group;
    }
    var allowed = new List<SecurityIdentifier> { who, new SecurityIdentifier(WellKnownSidType.WorldSid, null) };
    if (logon != null) allowed.Add(logon);
    var list = new SID_AND_ATTRIBUTES[allowed.Count];
    for (int i = 0; i < list.Length; i++) list[i].Sid = Pointer(allowed[i]);
    IntPtr token;
    const uint flags = 0x1 | 0x4 | 0x8; // DISABLE_MAX_PRIVILEGE, LUA_TOKEN, WRITE_RESTRICTED
    Check(CreateRestrictedToken(own, flags, 0, IntPtr.Zero, 0, IntPtr.Zero, (uint)list.Length, list, out token), "CreateRestrictedToken");

    // Who may use the pipes and processes that the command makes: itself has to be among them.
    var security = new RawSecurityDescriptor("D:(A;;GA;;;" + user.Value + ")(A;;GA;;;SY)(A;;GA;;;" + who.Value + ")");
    var acl = new byte[security.DiscretionaryAcl.BinaryLength];
    security.DiscretionaryAcl.GetBinaryForm(acl, 0);
    IntPtr memory = Marshal.AllocHGlobal(acl.Length);
    Marshal.Copy(acl, 0, memory, acl.Length);
    IntPtr holder = memory;
    Check(SetTokenInformation(token, 6 /* TokenDefaultDacl */, ref holder, (uint)IntPtr.Size), "SetTokenInformation");
    return token;
  }

  static List<SecurityIdentifier> Groups(IntPtr token) {
    uint size;
    GetTokenInformation(token, 2 /* TokenGroups */, IntPtr.Zero, 0, out size);
    IntPtr memory = Marshal.AllocHGlobal((int)size);
    Check(GetTokenInformation(token, 2, memory, size, out size), "GetTokenInformation");
    int count = Marshal.ReadInt32(memory);
    var groups = new List<SecurityIdentifier>();
    int step = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
    for (int i = 0; i < count; i++) {
      groups.Add(new SecurityIdentifier(Marshal.ReadIntPtr(memory, IntPtr.Size + i * step)));
    }
    return groups;
  }

  static IntPtr Pointer(SecurityIdentifier sid) {
    var bytes = new byte[sid.BinaryLength];
    sid.GetBinaryForm(bytes, 0);
    IntPtr memory = Marshal.AllocHGlobal(bytes.Length);
    Marshal.Copy(bytes, 0, memory, bytes.Length);
    return memory;
  }

  // All processes of the command end with this one, and cannot send keys or messages to other windows.
  static IntPtr MakeJob() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    Check(job != IntPtr.Zero, "CreateJobObject");
    var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    limits.BasicLimitInformation.LimitFlags = 0x2000; // KILL_ON_JOB_CLOSE
    Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))), "SetInformationJobObject");
    uint window = 0xFF; // all limits for windows, the clipboard, the desktop and signing out
    Check(SetInformationJobObject(job, 4, ref window, 4), "SetInformationJobObject");
    return job;
  }

  static void Check(bool ok, string what) {
    if (ok) return;
    int error = Marshal.GetLastWin32Error();
    throw new Exception(what + ": " + new Win32Exception(error).Message + " (" + error + ")");
  }

  // ----------------------------------------------------------------- Windows

  [StructLayout(LayoutKind.Sequential)]
  struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public ulong Io1, Io2, Io3, Io4, Io5, Io6;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref uint info, uint size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr info, uint size, out uint needed);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, ref IntPtr info, uint size);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disabledCount, IntPtr disabled, uint removedCount, IntPtr removed,
    uint restrictedCount, [In] SID_AND_ATTRIBUTES[] restricted, out IntPtr result);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessAsUser(IntPtr token, string program, StringBuilder commandLine, IntPtr processSecurity, IntPtr threadSecurity,
    bool inheritHandles, uint flags, IntPtr environment, string directory, ref STARTUPINFO start, out PROCESS_INFORMATION process);
}
