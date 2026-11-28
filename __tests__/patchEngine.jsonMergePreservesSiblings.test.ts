import { applyJsonMergePatchSafe, applyJsonMerge } from "../lib/diagnostics/smartPatch";

describe("patch engine jsonMerge preserves sibling keys", () => {
  it("keeps existing buildType while adding withoutCredentials", async () => {
    const files = [
      {
        path: "eas.json",
        content:
          '{"build":{"preview":{"android":{"buildType":"apk"}}}}\n',
      },
    ];

    const next = await applyJsonMergePatchSafe(files, [
      {
        path: "eas.json",
        patch: {
          build: {
            preview: {
              android: {
                withoutCredentials: true,
              },
            },
          },
        },
      },
    ]);

    const parsed = JSON.parse(next.find((f) => f.path === "eas.json")?.content ?? "{}");
    expect(parsed.build.preview.android.buildType).toBe("apk");
    expect(parsed.build.preview.android.withoutCredentials).toBe(true);
  });

  it("reports invalid json parse errors with safe fallback", async () => {
    const files = [
      {
        path: "eas.json",
        content: '{invalid',
      },
    ];

    await expect(
      applyJsonMergePatchSafe(files, [
        {
          path: "eas.json",
          patch: { build: { preview: {} } },
        },
      ]),
    ).rejects.toThrow("Invalid JSON:");
  });

  it("enforces depth and aggregate limits in newly added objects and arrays", () => {
    let nested: unknown = { enabled: true };
    for (let index = 0; index < 45; index += 1) nested = { child: [nested] };
    expect(applyJsonMerge("{}", { newlyAdded: nested })).toMatchObject({ ok: false, error: expect.stringContaining("zu tief") });
    expect(applyJsonMerge("{}", { newlyAdded: Array(20_001).fill("x") })).toMatchObject({ ok: false });
    expect(applyJsonMerge("{}", { newlyAdded: { text: "x".repeat(1_000_001) } })).toMatchObject({ ok: false });
  });

  it("applies nested null deletion to new objects while keeping array values intact", () => {
    const next = applyJsonMerge("{}", { added: { remove: null, list: [{ label: null }] } });
    expect(next).toMatchObject({ ok: true });
    if (next.ok) expect(next.nextObj).toEqual({ added: { list: [{ label: null }] } });
  });

});
