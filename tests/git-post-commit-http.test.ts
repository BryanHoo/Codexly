import { createRustWebServer } from "../src/rust-web-server.js";
import { LocalProjectRepository, SqliteStateRepository } from "@codexly/server";
import { CodexlyClient } from "@codexly/client";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const executeFile = promisify(execFile);
async function git(root: string, ...args: string[]) {
  return executeFile("git", ["-C", root, ...args], { encoding: "utf8" });
}

it("refreshes overlapping snapshots after an HTTP commit and pushes the new HEAD", async () => {
  const temporaryRoot = await realpath(await mkdtemp(join(tmpdir(), "codexly-http-post-commit-")));
  const root = join(temporaryRoot, "repository");
  const remote = join(temporaryRoot, "remote.git");
  const app = createRustWebServer(
    { staticRoot: join(temporaryRoot, "web"), workspaceRoots: [root] },
    temporaryRoot,
    { ...process.env, CODEXLY_FIXTURE_CONTROL: temporaryRoot },
    fileURLToPath(new URL("./fixtures/fake-acp-host.mjs", import.meta.url)),
  );
  const store = await SqliteStateRepository.open(join(temporaryRoot, "state-v2.sqlite3"));
  try {
    await executeFile("git", ["init", "--initial-branch=main", root]);
    await executeFile("git", ["init", "--bare", remote]);
    await git(root, "config", "user.name", "Codexly Test");
    await git(root, "config", "user.email", "codexly@example.com");
    await writeFile(join(root, "change.txt"), "before\n");
    await git(root, "add", "--all");
    await git(root, "commit", "-m", "chore(test): 初始化仓库");
    await git(root, "remote", "add", "origin", remote);
    await git(root, "push", "--set-upstream", "origin", "main");
    const project = await new LocalProjectRepository(store, store).register({
      idempotencyKey: "register",
      name: "repo",
      roots: [{ path: root }],
    });
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = new CodexlyClient({ baseUrl });
    await writeFile(join(root, "change.txt"), "after\n");
    const before = await client.getProjectGitStatus(project.id, { rootPath: root });
    const generate = (
      path: string,
      body: object,
      method = "POST",
      signal: AbortSignal | null = null,
    ) =>
      fetch(baseUrl + path, {
        method,
        signal,
        headers: { "content-type": "application/json", "idempotency-key": "generation" },
        body: JSON.stringify(body),
      });
    const optimize = "/v1/projects/" + project.id + "/prompt-optimization";
    const prompt = { text: "测试优化请求" };
    expect((await generate(optimize, prompt)).status).toBe(400);
    expect(
      (await generate("/v1/application-preferences", { promptOptimizationEnabled: true }, "PATCH"))
        .status,
    ).toBe(200);
    const commit =
      "/v1/projects/" + project.id + "/git/commit-message?rootPath=" + encodeURIComponent(root);
    const changes = { expectedSnapshot: before.snapshot, paths: ["change.txt"] };
    const hold = join(temporaryRoot, "hold-generation");
    await writeFile(hold, "");
    const log = () => readFile(join(temporaryRoot, "generation"), "utf8").catch(() => "");
    let marks = "";
    for (const [path, body] of [
      [optimize, prompt],
      [commit, changes],
    ] as const) {
      const controller = new AbortController();
      const request = generate(path, body, "POST", controller.signal).catch(() => null);
      try {
        await expect.poll(log, { timeout: 5000 }).toBe(marks + "start ");
      } finally {
        controller.abort();
        await request;
      }
      marks += "start cancel ";
      await expect.poll(log, { timeout: 3000 }).toBe(marks);
    }
    await rm(hold);
    expect(await (await generate(optimize, prompt)).json()).toEqual({ text: "优化完成" });
    const generated = await generate(commit, changes);
    expect(await generated.json()).toEqual({ message: "fix: 同步变更", snapshot: before.snapshot });
    const committed = await client.commitProjectChanges(project.id, root, {
      action: "commit",
      expectedSnapshot: before.snapshot,
      message: "fix(git): 验证提交后的并发刷新",
      paths: ["change.txt"],
    });
    expect(committed.status.snapshot).not.toBe(before.snapshot);
    // 两次读取并发发起，旧快照也应读取当前 HEAD。写操作仍须校验分支与 HEAD。
    const [earlier, refreshed] = await Promise.all(
      [before, committed.status].map(({ snapshot }) =>
        client.pushProjectCommits(project.id, root, {
          action: "inspect",
          expectedSnapshot: snapshot,
        }),
      ),
    );
    expect(earlier?.remoteState?.head).toBe(committed.commitSha);
    await expect(
      client.pushProjectCommits(project.id, root, {
        action: "push",
        expectedSnapshot: committed.status.snapshot,
        expectedHead: "0".repeat(40),
        expectedBranch: "main",
      }),
    ).rejects.toMatchObject({ code: "GIT_STATUS_CHANGED" });
    expect(refreshed?.remoteState).toMatchObject({ head: committed.commitSha, ahead: 1 });
    const pushed = await client.pushProjectCommits(project.id, root, {
      action: "push",
      expectedSnapshot: committed.status.snapshot,
      expectedHead: committed.commitSha,
      expectedBranch: "main",
    });
    expect(pushed.pushStatus).toBe("pushed");
    expect((await git(remote, "rev-parse", "main")).stdout.trim()).toBe(committed.commitSha);
  } finally {
    await app.close();
    await store.close();
    await rm(temporaryRoot, { force: true, recursive: true });
  }
});

it("commits a large HTTP selection in one commit and keeps the unselected index entry", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "codexly-large-commit-")));
  const store = await SqliteStateRepository.open(join(directory, "state-v2.sqlite3"));
  const root = join(directory, "repository");
  const app = createRustWebServer(
    { staticRoot: join(directory, "web"), workspaceRoots: [root] },
    directory,
  );
  try {
    await executeFile("git", ["init", "--initial-branch=main", root]);
    await git(root, "config", "user.name", "Codexly Test");
    await git(root, "config", "user.email", "codexly@example.invalid");
    await writeFile(join(root, "unselected.txt"), "initial");
    await git(root, "add", "--all");
    await git(root, "commit", "-m", "initial");
    const paths = Array.from({ length: 800 }, (_, index) => {
      const directory = index < 400 ? "staged" : "unstaged";
      return `${directory}/${"long-file-name-".repeat(8)}${String(index)}.txt`;
    });
    await Promise.all(["staged", "unstaged"].map((directory) => mkdir(join(root, directory))));
    await Promise.all(paths.map((path) => writeFile(join(root, path), path)));
    await writeFile(join(root, "unselected.txt"), "keep staged\n");
    await git(root, "add", "--", "staged", "unselected.txt");
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = new CodexlyClient({ baseUrl });
    const project = await new LocalProjectRepository(store, store).register({
      name: "large",
      roots: [{ path: root }],
      idempotencyKey: "add",
    });
    const status = await client.getProjectGitStatus(project.id, { rootPath: root });
    await client.commitProjectChanges(project.id, root, {
      action: "commit",
      expectedSnapshot: status.snapshot,
      message: "test(git): 一次提交全部勾选文件",
      paths,
    });
    const saved = await git(root, "diff-tree", "--no-commit-id", "--name-only", "-z", "-r", "HEAD");
    expect(saved.stdout.split("\0").filter(Boolean).sort()).toEqual(paths.toSorted());
    expect((await git(root, "rev-list", "--count", "HEAD")).stdout.trim()).toBe("2");
    expect((await git(root, "diff", "--cached", "--name-only")).stdout.trim()).toBe(
      "unselected.txt",
    );
  } finally {
    await app.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);

it("keeps task worktrees under the original project until opened independently", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "codexly-worktree-test-")));
  const root = join(directory, "source");
  const store = await SqliteStateRepository.open(join(directory, "state-v2.sqlite3"));
  const app = createRustWebServer(
    { staticRoot: join(directory, "web"), workspaceRoots: [root] },
    directory,
    process.env,
    fileURLToPath(new URL("./fixtures/fake-acp-host.mjs", import.meta.url)),
  );
  try {
    await executeFile("git", ["init", "--initial-branch=main", root]);
    await git(root, "config", "user.name", "Codexly Test");
    await git(root, "config", "user.email", "codexly@example.invalid");
    await git(root, "commit", "--allow-empty", "-m", "initial");
    const project = await new LocalProjectRepository(store, store).register({
      name: "source",
      roots: [{ path: root }],
      idempotencyKey: "add",
    });
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = new CodexlyClient({ baseUrl });
    const status = () => client.getProjectGitStatus(project.id, { rootPath: root });
    const created = await client.createTaskWorktree(project.id, root, {
      branch: "task-feature",
      expectedSnapshot: (await status()).snapshot,
    });
    expect(created.worktree.current).toBe(false);
    const worktreePath = created.worktree.path;
    expect((await git(worktreePath, "branch", "--show-current")).stdout.trim()).toBe(
      "task-feature",
    );
    const task = await client.startWorktreeTask(project.id, {
      rootPath: root,
      worktreePath,
      engine: "claude",
    });
    expect(task.task.projectId).toBe(project.id);
    expect(await store.catalog("task.read", { id: task.task.id })).toMatchObject({
      cwd: worktreePath,
      projectId: project.id,
    });
    expect(await (await fetch(baseUrl + "/v1/projects")).json()).toEqual({
      data: [project],
      nextCursor: null,
    });
    const opened = await client.switchProjectWorktree(project.id, root, { path: worktreePath });
    expect(opened.projects.data).toHaveLength(2);
    expect(opened.project.roots[0]?.path).toBe(worktreePath);
    const another = await client.createProjectWorktree(project.id, root, {
      branch: "new-project",
      expectedSnapshot: (await status()).snapshot,
    });
    expect(another.projects.data).toHaveLength(3);
    expect(another.worktree.branch).toBe("new-project");
    await expect(
      client.switchProjectWorktree(project.id, root, { path: directory }),
    ).rejects.toMatchObject({ status: 409 });
  } finally {
    await app.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);
