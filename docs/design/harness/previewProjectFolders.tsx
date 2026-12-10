import { createRoot } from "react-dom/client";
import { useState } from "react";
import { Button, Dialog, Field } from "../../../apps/desktop/src/ui";
import { folderName, folders } from "./previewProjectFiles";

const paths = [...folders.keys()].sort();

function FolderDialog({ path, choosing, complete }: { path: string; choosing: boolean; complete: (path: string | null) => void }) {
  const [selection, setSelection] = useState(path);
  return <Dialog open size="sm" title={choosing ? "Choose a project folder" : folderName(path)}
    description={choosing ? "Choose an example folder from this preview computer." : path}
    onOpenChange={open => { if (!open) complete(null); }}
    footer={choosing ? <>
      <Button onClick={() => complete(null)}>Cancel</Button>
      <Button variant="primary" onClick={() => complete(selection)}>Choose folder</Button>
    </> : <Button onClick={() => complete(null)}>Done</Button>}>
    {choosing ? <Field label="Example folder">
      <select className="ui-input" value={selection} onChange={event => setSelection(event.target.value)}>
        {paths.map(item => <option key={item} value={item}>{folderName(item)}</option>)}
      </select>
    </Field> : <div>
      {(folders.get(path) ?? []).map(file => <details key={file.name} className="work-connector-disclosure">
        <summary>{file.name}</summary>
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{file.content}</pre>
      </details>)}
    </div>}
  </Dialog>;
}

function showFolderDialog(path: string, choosing: boolean): Promise<string | null> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const opener = document.activeElement;
  return new Promise(resolve => {
    function complete(result: string | null) {
      root.unmount();
      container.remove();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
      resolve(result);
    }
    root.render(<FolderDialog path={path} choosing={choosing} complete={complete} />);
  });
}

export function choosePreviewFolder(usedPaths: Set<string>) {
  return showFolderDialog(paths.find(path => !usedPaths.has(path)) ?? paths[0], true);
}

export async function openPreviewFolder(path: string) {
  await showFolderDialog(path, false);
}
