import { describe, expect, it, vi } from "vitest";
import { GitHubClient } from "../fetchers/client";
import { collectEngineData } from "../fetchers/collect";

vi.mock("../fetchers/graphql", async (importOriginal) => {
  const graphql = await importOriginal<typeof import("../fetchers/graphql")>();
  return {
    ...graphql,
    fetchProfileCore: async () => ({ user: {}, summary: graphql.emptyGraphQLSummary() }),
  };
});

async function collect(root: string[], paths: string[] | Error, { restBudget = 34, truncated = false, abortOnTree = false } = {}) {
  const controller = new AbortController();
  const client = new GitHubClient("", { rest: restBudget, graphql: 10, search: 2 }, { signal: controller.signal });
  const treeCalls: string[] = [];
  vi.spyOn(client, "graphql").mockImplementation(async (query) => {
    if (query.includes("RepoListPage")) {
      return { user: { repositories: { nodes: [{ name: "app" }], pageInfo: { hasNextPage: false } } } };
    }
    if (query.includes("RepoEnrichmentBatch")) {
      return { repo_0: {
        rootTree: { entries: root.map((name) => ({ name, type: name.includes(".") ? "blob" : "tree" })) },
        defaultBranchRef: { target: { history: { nodes: [{ oid: "abc123" }] } } },
      } };
    }
    return {};
  });
  vi.spyOn(client, "rest").mockImplementation(async (path) => {
    let data: unknown = [];
    if (path.includes("/git/trees/")) {
      treeCalls.push(path);
      if (paths instanceof Error) {
        if (abortOnTree) controller.abort(paths);
        throw paths;
      }
      data = { tree: paths.map((path) => ({ type: "blob", path })), truncated };
    }
    return { data, headers: new Headers(), cached: false };
  });
  const { data } = await collectEngineData(client, "dev");
  return { tests: data.qualities["dev/app"]?.testsPresent, treeCalls, unavailable: data.unavailable };
}

describe("repository test detection", () => {
  it.each(["src/dashboard/scale.test.ts", "packages/ui/src/button.spec.jsx"])(
    "finds %s at the sampled commit", async (path) => {
      const result = await collect(["package.json", path.split("/")[0]!], [path]);
      expect(result.tests).toBe(true);
      expect(result.treeCalls).toEqual(["/repos/dev/app/git/trees/abc123?recursive=1"]);
    },
  );

  it.each(["tests", "vitest.config.ts", "main.spec.js"])("uses %s without another request", async (entry) => {
    expect(await collect(["src", entry], [])).toMatchObject({ tests: true, treeCalls: [] });
  });

  it("ignores dependency tests and ordinary source files", async () => {
    const result = await collect(["package.json", "src"], ["src/main.ts", "node_modules/lib/main.test.ts"]);
    expect(result.tests).toBe(false);
  });

  it("respects the remaining request budget", async () => {
    expect(await collect(["src"], ["src/main.test.ts"], { restBudget: 0 })).toMatchObject({ tests: false, treeCalls: [] });
  });

  it("keeps the original result without exposing a failed request", async () => {
    const result = await collect(["src"], new Error("private response"));
    expect(result.tests).toBe(false);
    expect(result.unavailable["dev/app-test-tree"]).toMatch(/could not read/);
    expect(JSON.stringify(result.unavailable)).not.toContain("private response");
  });

  it("does not suppress cancellation", async () => {
    await expect(collect(["src"], new DOMException("Cancelled", "AbortError"))).rejects.toMatchObject({ name: "AbortError" });
  });

  it("propagates the caller's timeout during the last tree lookup", async () => {
    const timeout = new DOMException("Caller timed out", "TimeoutError");
    await expect(collect(["src"], timeout, { abortOnTree: true })).rejects.toBe(timeout);
  });

  it("keeps a request-local timeout recoverable", async () => {
    const result = await collect(["src"], new DOMException("Request timed out", "TimeoutError"));
    expect(result.unavailable["dev/app-test-tree"]).toMatch(/could not read/);
  });

  it("accepts positive evidence even if the remaining tree is truncated", async () => {
    const result = await collect(["src"], ["src/main.test.ts"], { truncated: true });
    expect(result.tests).toBe(true);
    expect(result.unavailable["dev/app-test-tree"]).toBeUndefined();
  });

  it("reports an incomplete scan if a truncated tree has no match", async () => {
    const result = await collect(["src"], ["src/main.ts"], { truncated: true });
    expect(result.tests).toBe(false);
    expect(result.unavailable["dev/app-test-tree"]).toMatch(/truncated/i);
  });
});
