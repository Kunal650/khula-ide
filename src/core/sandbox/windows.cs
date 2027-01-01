// Runs one command on Windows with less power than the person has.
//
// The command runs at the "low" integrity level. Windows refuses such a process
// every write to what belongs to the person, whose files have the "medium" level,
// and keeps it from controlling the person's other programs. The project folder and
// a folder for temporary files get the label "low" too, so the command can write there.
// This has a side effect: Windows starts every program that lies in such a folder at the
// low level, also when the person starts it. (A label "medium" without the refusal would
// avoid that, but Windows then refuses to write all the same. We tried.)
//
// What this does NOT do: it does not limit reading, and it does not limit the
// network. Both need an administrator, whom Khula never asks for. And a command in
// the sandbox of one project can write to other projects whose sandbox is on.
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
      string cwd = null, command = null;
      var write = new List<string>();
      var keep = new List<string>();
      for (int i = 1; i < args.Length; i++) {
        string value = i + 1 < args.Length ? args[i + 1] : null;
        if (value == null) throw new ArgumentException("Value missing after " + args[i]);
        switch (args[i++]) {
          case "--cwd": cwd = value; break;
          case "--write": write.Add(value); break;
          case "--keep": keep.Add(value); break;
          case "--command": command = value; break;
          default: throw new ArgumentException("Unknown argument");
        }
      }
      switch (args[0]) {
        case "grant": Grant(write, keep); return 0;
        case "forget":
          foreach (string path in write) Forget(path);
          foreach (string path in keep) Forget(path);
          return 0;
        case "run":
          Grant(write, keep);
          return Run(cwd, command);
        default: throw new ArgumentException("Unknown action");
      }
    } catch (Exception error) {
      Console.Error.WriteLine("The sandbox could not start: " + error.Message);
      return FailedToStart;
    }
  }

  // ------------------------------------------------------- labels on folders

  // ML: integrity label, OICI: also for what is in the folder, NW: no writing from below, ME: medium, LW: low.
  const string Open = "S:(ML;OICI;NW;;;LW)";
  const string Closed = "S:(ML;OICI;NW;;;ME)";
  const string ClosedFile = "S:(ML;;NW;;;ME)";
  const uint LabelInformation = 0x10;

  // First what stays closed: there must be no moment without that.
  static void Grant(List<string> write, List<string> keep) {
    foreach (string path in keep) {
      if (Directory.Exists(path)) SetLabel(path, Closed);
      else if (File.Exists(path)) SetLabel(path, ClosedFile);
    }
    foreach (string path in write) {
      // The right to delete whatever is in a folder would include .git. The rights to the files themselves are enough.
      Change(path, new FileSystemAccessRule(Me(), FileSystemRights.DeleteSubdirectoriesAndFiles, AccessControlType.Deny), true);
      if (Label(path) == Open) continue;
      try {
        SetLabel(path, Open);
      } catch (UnauthorizedAccessException) {
        // Labels need a right that folders outside the home folder often do not give. Their owner can add it.
        Change(path, LabelRight(), true);
        SetLabel(path, Open);
      }
    }
  }

  static void Forget(string path) {
    if (!Directory.Exists(path) && !File.Exists(path)) return;
    if (Label(path) != "") SetLabel(path, "S:");
    if (!Directory.Exists(path)) return;
    Change(path, new FileSystemAccessRule(Me(), FileSystemRights.DeleteSubdirectoriesAndFiles, AccessControlType.Deny), false);
    Change(path, LabelRight(), false);
  }

  static SecurityIdentifier Me() {
    using (var me = WindowsIdentity.GetCurrent()) return me.User;
  }

  static FileSystemAccessRule LabelRight() {
    return new FileSystemAccessRule(Me(), FileSystemRights.TakeOwnership, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow);
  }

  // Adds or removes exactly this rule.
  static void Change(string path, FileSystemAccessRule rule, bool add) {
    DirectorySecurity security = Directory.GetAccessControl(path, AccessControlSections.Access);
    bool there = false;
    foreach (FileSystemAccessRule other in security.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
      if (other.IdentityReference.Equals(rule.IdentityReference) && other.AccessControlType == rule.AccessControlType
        && other.InheritanceFlags == rule.InheritanceFlags && (other.FileSystemRights & rule.FileSystemRights) == rule.FileSystemRights) {
        there = true;
        if (!add && (other.FileSystemRights & ~FileSystemRights.Synchronize) != rule.FileSystemRights) return; // Not ours.
      }
    }
    if (there == add) return;
    if (add) security.AddAccessRule(rule); else security.RemoveAccessRuleSpecific(rule);
    Directory.SetAccessControl(path, security);
  }

  // The label that the folder itself has, or "".
  static string Label(string path) {
    IntPtr owner, group, dacl, sacl, descriptor;
    int error = GetNamedSecurityInfo(path, 1, LabelInformation, out owner, out group, out dacl, out sacl, out descriptor);
    if (error != 0) throw new Win32Exception(error);
    IntPtr text;
    uint length;
    Check(ConvertSecurityDescriptorToStringSecurityDescriptor(descriptor, 1, LabelInformation, out text, out length), "ConvertSecurityDescriptorToStringSecurityDescriptor");
    string label = Marshal.PtrToStringUni(text);
    LocalFree(text);
    LocalFree(descriptor);
    int at = label.IndexOf("(ML;", StringComparison.Ordinal);
    return at < 0 ? "" : "S:" + label.Substring(at, label.IndexOf(')', at) - at + 1);
  }

  static void SetLabel(string path, string label) {
    if (Label(path) == label) return;
    IntPtr descriptor, sacl;
    uint size;
    bool present, defaulted;
    Check(ConvertStringSecurityDescriptorToSecurityDescriptor(label, 1, out descriptor, out size), "ConvertStringSecurityDescriptorToSecurityDescriptor");
    Check(GetSecurityDescriptorSacl(descriptor, out present, out sacl, out defaulted), "GetSecurityDescriptorSacl");
    int error = SetNamedSecurityInfo(path, 1, LabelInformation, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
    LocalFree(descriptor);
    if (error == 5) throw new UnauthorizedAccessException("Windows does not let you label " + path + ". Is it yours?");
    if (error != 0) throw new Exception(path + ": " + new Win32Exception(error).Message);
  }

  // ------------------------------------------------------------- the command

  static int Run(string cwd, string command) {
    IntPtr token = LowToken();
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

  static IntPtr LowToken() {
    IntPtr own, token;
    // assign primary, duplicate, query, adjust default
    Check(OpenProcessToken(GetCurrentProcess(), 0x1 | 0x2 | 0x8 | 0x80, out own), "OpenProcessToken");
    const uint flags = 0x1 | 0x4; // DISABLE_MAX_PRIVILEGE, and LUA_TOKEN: no administrator
    Check(CreateRestrictedToken(own, flags, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out token), "CreateRestrictedToken");
    var low = new SecurityIdentifier("S-1-16-4096");
    var bytes = new byte[low.BinaryLength];
    low.GetBinaryForm(bytes, 0);
    IntPtr memory = Marshal.AllocHGlobal(bytes.Length);
    Marshal.Copy(bytes, 0, memory, bytes.Length);
    var label = new SID_AND_ATTRIBUTES();
    label.Sid = memory;
    label.Attributes = 0x20; // SE_GROUP_INTEGRITY
    Check(SetTokenInformation(token, 25 /* TokenIntegrityLevel */, ref label, (uint)(Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES)) + bytes.Length)), "SetTokenInformation");

    // What the command makes belongs to the person. An administrator's token would name the administrators,
    // and the command, which is none any more, could not open its own pipes.
    SecurityIdentifier me = Me();
    bytes = new byte[me.BinaryLength];
    me.GetBinaryForm(bytes, 0);
    memory = Marshal.AllocHGlobal(bytes.Length);
    Marshal.Copy(bytes, 0, memory, bytes.Length);
    Check(SetTokenInformation(token, 4 /* TokenOwner */, ref memory, (uint)IntPtr.Size), "SetTokenInformation (owner)");
    IntPtr descriptor, dacl;
    uint size;
    bool present, defaulted;
    Check(ConvertStringSecurityDescriptorToSecurityDescriptor("D:(A;;GA;;;" + me.Value + ")(A;;GA;;;SY)", 1, out descriptor, out size), "ConvertStringSecurityDescriptorToSecurityDescriptor");
    Check(GetSecurityDescriptorDacl(descriptor, out present, out dacl, out defaulted), "GetSecurityDescriptorDacl");
    Check(SetTokenInformation(token, 6 /* TokenDefaultDacl */, ref dacl, size), "SetTokenInformation (access)");
    return token;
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
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, ref SID_AND_ATTRIBUTES info, uint size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, ref IntPtr info, uint size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorDacl(IntPtr descriptor, out bool present, out IntPtr dacl, out bool defaulted);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disabledCount, IntPtr disabled, uint removedCount, IntPtr removed,
    uint restrictedCount, IntPtr restricted, out IntPtr result);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  static extern int GetNamedSecurityInfo(string name, int type, uint what, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  static extern int SetNamedSecurityInfo(string name, int type, uint what, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string text, uint revision, out IntPtr descriptor, out uint size);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr descriptor, uint revision, uint what, out IntPtr text, out uint length);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetSecurityDescriptorSacl(IntPtr descriptor, out bool present, out IntPtr sacl, out bool defaulted);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessAsUser(IntPtr token, string program, StringBuilder commandLine, IntPtr processSecurity, IntPtr threadSecurity,
    bool inheritHandles, uint flags, IntPtr environment, string directory, ref STARTUPINFO start, out PROCESS_INFORMATION process);
}
