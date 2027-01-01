import { v4 as createUuid } from "uuid";
type SearchProject = Readonly<{
  id: string;
  name: string;
  roots: readonly Readonly<{ path: string }>[];
}>;

export type SearchFile<File> = File & Readonly<{ projectId: string; projectName: string }>;

export async function searchFiles<File extends { path: string }>(
  projects: readonly SearchProject[],
  query: string,
  signal: AbortSignal,
  read: (
    projectId: string,
    rootPath: string,
    query: string,
    sessionId: string,
    options: { signal: AbortSignal; cursor?: string },
  ) => Promise<{ data: readonly File[]; nextCursor?: string }>,
  cursor?: string,
) {
  const roots = projects.flatMap((project) => project.roots.map((root) => ({ project, root })));
  const files: SearchFile<File>[] = [];
  const failedRoots: string[] = [];
  signal.throwIfAborted();
  const start = cursor ? Number(cursor.split(":", 1)[0]) : 0;
  const after = cursor?.slice(cursor.indexOf(":") + 1);
  let nextCursor: string | undefined;
  // 按根目录顺序合并，最多并行预取下一个目录。只记录实际显示的末项，慢目录不因返回顺序被跳过。
  const prefetch = new AbortController();
  const prefetchSignal = AbortSignal.any([signal, prefetch.signal]);
  const fetchPage = async (index: number) => {
    const entry = roots[index];
    if (!entry) return;
    const { root, project } = entry;
    try {
      return await read(project.id, root.path, query, createUuid(), {
        signal: index === start ? signal : prefetchSignal,
        ...(index === start && after ? { cursor: after } : {}),
      });
    } catch {
      return;
    }
  };
  let pending = fetchPage(start);
  for (let index = start; index < roots.length; index++) {
    const entry = roots[index];
    if (!entry) break;
    const current = pending;
    pending = fetchPage(index + 1);
    const page = await current;
    signal.throwIfAborted();
    const { root, project } = entry;
    if (!page) {
      failedRoots.push(project.name + ": " + root.path);
      continue;
    }
    const visible = page.data.slice(0, 50 - files.length);
    for (const item of visible)
      files.push({ ...item, projectId: project.id, projectName: project.name });
    const tail = visible.length < page.data.length ? visible.at(-1)?.path : page.nextCursor;
    if (tail || files.length === 50) {
      prefetch.abort();
      if (tail) nextCursor = String(index) + ":" + tail;
      else if (index + 1 < roots.length) nextCursor = String(index + 1) + ":";
      break;
    }
  }
  const needle = query.trim().toLowerCase();
  files.sort(
    (left, right) =>
      Number(right.path.toLowerCase() === needle) - Number(left.path.toLowerCase() === needle) ||
      left.projectName.localeCompare(right.projectName) ||
      left.path.localeCompare(right.path),
  );
  return { failedRoots, files, truncated: nextCursor !== undefined, nextCursor };
}
