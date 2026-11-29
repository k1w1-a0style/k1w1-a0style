import { parseCiLiteArtifactJson, readCiLiteArtifactPayloadCandidate } from "../components/CiLiteHeaderButton/hooks/useCiLiteWorkflowArtifactHelpers";
import { normalizePreflightPatch } from "../components/ciLite/ciLiteUtils";

describe("CI-Lite flow-near typing/parsing guards", () => {
  it("preserves the checked-out SHA separately from legacy dispatch SHA fields", () => {
    const sourceCommit = "a".repeat(40);
    const dispatchCommit = "b".repeat(40);
    const text = JSON.stringify({
      ok: true,
      ref: "feature/example",
      github_run_id: "42",
      source_commit_sha: sourceCommit,
      github_sha: dispatchCommit,
      source_sha: dispatchCommit,
    });
    expect(parseCiLiteArtifactJson(readCiLiteArtifactPayloadCandidate({ text }))).toMatchObject({
      ok: true,
      ref: "feature/example",
      github_run_id: 42,
      source_commit_sha: sourceCommit,
      github_sha: dispatchCommit,
      source_sha: dispatchCommit,
    });
  });

  it.each([[[]], [{ ok: "false" }], [{ ok: true, github_run_id: "invalid" }], [{ ok: true, ref: [] }]])(
    "fails closed on malformed workflow results",
    (payload) => expect(() => parseCiLiteArtifactJson(payload)).toThrow("Artifact JSON missing or invalid"),
  );

  it("still normalizes plain preflight patch JSON payloads", () => {
    const patch = normalizePreflightPatch({
      upsert: [{ path: "README.md", content: "ok" }],
      explanation: "test",
    });

    expect(patch.upsert).toHaveLength(1);
    expect(patch.explanation).toBe("test");
  });

  it("unwraps { patch: ... } but fails safely on invalid shapes", () => {
    const wrapped = normalizePreflightPatch({
      patch: {
        delete: ["README.md"],
      },
    });
    expect(wrapped.delete).toEqual(["README.md"]);

    expect(() => normalizePreflightPatch(null)).toThrow("Patch JSON ist leer oder ungültig.");
    expect(() => normalizePreflightPatch({ explanation: "only text" })).toThrow(
      "Patch hat keine Operationen (upsert/delete/jsonMerge).",
    );
  });

  it("keeps legacy top-level patch semantics when wrapped patch field is invalid", () => {
    const fromTopLevel = normalizePreflightPatch({
      patch: "not-an-object",
      upsert: [{ path: "README.md", content: "fallback-works" }],
    });
    expect(fromTopLevel.upsert).toEqual([{ path: "README.md", content: "fallback-works" }]);

    expect(() =>
      normalizePreflightPatch({
        patch: {
          upsert: "bad-shape",
        },
      }),
    ).toThrow("Patch hat keine Operationen (upsert/delete/jsonMerge).");
  });
});
