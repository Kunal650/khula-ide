/** Changes across files: renaming a symbol and replacing text. The person sees each one first. */
import type { FileEdits, PlannedEdit } from "../../shared/protocol.ts";
import { fill, h, uid } from "../lib/dom.ts";
import { sendNow } from "../lib/language.ts";
import { rpc } from "../lib/rpc.ts";
import { exact, label } from "../lib/visible.ts";
import { openDialog } from "../parts/dialog.ts";
import { toast } from "../parts/toast.ts";
import { settleUnsaved, symbolAtCursor } from "./editor.ts";
import { field, outcome } from "./form.ts";

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

interface Preview {
  title: string;
  files: FileEdits[];
  notes: string[];
  /** For the button: "Rename" or "Replace". */
  verb: string;
  /** Leaving one out is dangerous here. */
  whole?: boolean;
  done?: () => void;
}

function preview({ title, files, notes, verb, whole, done }: Preview): void {
  const chosen = new Map(files.map((file) => [file, new Set<PlannedEdit>(file.edits)]));
  const status = outcome("Changing the files\u2026");
  const submit = h("button", { type: "button", class: "button button-primary", "data-autofocus": true });
  const warning = h("p", { class: "hint-text", hidden: true }, "Places that you leave out keep the old name, which may break the program.");
  const draw = (): void => {
    const sizes = [...chosen.values()].map((edits) => edits.size).filter(Boolean);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    submit.disabled = total === 0;
    submit.textContent = total ? `${verb} ${count(total, "place")} in ${count(sizes.length, "file")}` : "Nothing is chosen";
    warning.hidden = !whole || [...chosen].every(([file, edits]) => edits.size === file.edits.length);
  };

  const group = (file: FileEdits): HTMLElement => {
    const picked = chosen.get(file)!;
    const all = h("input", { type: "checkbox", checked: true, "aria-label": `All of ${file.path}` });
    const boxes = file.edits.map((edit) => {
      const box = h("input", { type: "checkbox", checked: true, "aria-label": `Line ${edit.range.start.line}: ${edit.oldText} becomes ${edit.newText}`, onchange: () => {
        if (box.checked) picked.add(edit); else picked.delete(edit);
        sync();
      } });
      return box;
    });
    const sync = (): void => {
      all.checked = picked.size > 0;
      all.indeterminate = picked.size > 0 && picked.size < file.edits.length;
      draw();
    };
    all.addEventListener("change", () => {
      file.edits.forEach((edit, i) => {
        boxes[i]!.checked = all.checked;
        if (all.checked) picked.add(edit); else picked.delete(edit);
      });
      sync();
    });
    const cut = file.path.lastIndexOf("/") + 1;
    return h("section", { class: "change-file" },
      h("label", { class: "change-head", title: file.path }, all, h("span", { class: "result-file" }, label(file.path.slice(cut))),
        h("small", null, label(file.path.slice(0, cut))), h("span", { class: "count" }, file.edits.length)),
      file.edits.map((edit, i) => h("label", { class: "change-row" }, boxes[i],
        h("span", { class: "line-number" }, edit.range.start.line),
        h("code", null, label(edit.lead.trimStart()), edit.oldText ? h("del", null, exact(edit.oldText)) : null,
          edit.newText ? h("ins", null, exact(edit.newText)) : null, label(edit.tail)))));
  };

  const { close } = openDialog({
    title, class: "changes",
    body: [notes.map((note) => h("p", null, note)), h("div", { class: "change-list" }, files.map(group)), warning, status.element],
    footer: (cancel) => [h("button", { type: "button", class: "button", onclick: cancel }, "Cancel"), submit],
  });
  submit.addEventListener("click", () => {
    submit.disabled = true;
    let failed: { path: string; message: string }[] = [];
    let changed: string[] = [];
    void status.run(async () => {
      ({ changed, failed } = await rpc.call("edits.apply", {
        files: [...chosen].flatMap(([{ path, version }, edits]) => (edits.size
          ? [{ path, version, edits: [...edits].map(({ range, newText }) => ({ range, newText })) }] : [])),
      }));
      if (failed.length) throw new Error(`${count(changed.length, "file was", "files were")} changed, and ${failed.length} not: ${failed.map((one) => `${one.path} (${one.message})`).join(", ")}`);
    }, "").then((ok) => {
      if (changed.length) done?.();
      if (!ok) return; // The button stays off: the preview no longer fits the files.
      close();
      toast(`Changed ${count(changed.length, "file")}.`);
    });
  });
  draw();
}

/** Asks for a new name of the symbol at the cursor, then shows every place. */
export async function renameSymbol(): Promise<void> {
  const found = symbolAtCursor();
  if (!found) return toast("Put the cursor on a name first.", "error");
  if (!(await settleUnsaved("Renaming changes files on disk, so your open files must be saved first."))) return;
  const input = h("input", { type: "text", value: found.word, autocomplete: "off", spellcheck: "false", required: true, "data-autofocus": true });
  const status = outcome("Looking for every use\u2026");
  const id = uid("rename");
  let open = true;
  const { close } = openDialog({
    title: "Rename in all files", class: "dialog-small",
    body: [h("form", { id, onsubmit: (event) => {
      event.preventDefault();
      const newName = input.value.trim();
      if (!newName || newName === found.word) return close();
      let files: FileEdits[] = [];
      void status.run(async () => {
        if (!sendNow(found.path)) throw new Error("There is no language support for this file now.");
        ({ files } = await rpc.call("lsp.rename", { path: found.path, position: found.position, newName }));
      }, "").then((ok) => {
        if (!ok || !open) return;
        close();
        preview({ title: `Rename ${found.word} to ${newName}`, files, notes: ["These are the uses that the language server found."], verb: "Rename", whole: true });
      });
    } }, field("New name", input)), status.element],
    footer: (cancel) => [h("button", { type: "button", class: "button", onclick: cancel }, "Cancel"),
      h("button", { type: "submit", class: "button button-primary", form: id }, "Show the changes")],
    onClose: () => { open = false; },
  });
  input.select();
}

/** Shows what replacing would change. */
export async function replaceInFiles(query: { query: string; regex: boolean; caseSensitive: boolean; replacement: string }, done: () => void): Promise<void> {
  if (!(await settleUnsaved("Replacing changes files on disk, so your open files must be saved first."))) return;
  const { files, truncated, skipped } = await rpc.call("search.replace", query);
  if (!files.length) return toast(skipped.length ? `Nothing can be replaced: ${skipped.join(", ")} cannot be edited safely.` : "There is nothing to replace.", "error");
  preview({
    title: "Replace in files", files, verb: "Replace", done,
    notes: [
      ...(truncated ? ["There are more matches than can be shown at once. Run it again for the rest."] : []),
      ...(skipped.length ? [`Left out, because Khula cannot edit them safely: ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ""}.`] : []),
    ],
  });
}
