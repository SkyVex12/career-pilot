const sampleFiles = import.meta.glob<string>("./project-folders/*/*", { eager: true, query: "?raw", import: "default" });
export const folders = new Map<string, { name: string; content: string }[]>();
for (const [key, content] of Object.entries(sampleFiles)) {
  const [, , folder, name] = key.split("/");
  const path = "C:/Demo/" + folder;
  const files = folders.get(path) ?? [];
  files.push({ name, content });
  folders.set(path, files);
}
export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
