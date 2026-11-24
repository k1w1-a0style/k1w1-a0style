import { materializeProjectFiles } from "../lib/projectMaterializer";
import type { ProjectFile } from "../shared/types/project";

describe("project materializer fail-safe file hydration", () => {
  it("ignores null/primitive/malformed file entries without crashing", () => {
    const malformedFiles = [
      null,
      undefined,
      123,
      "broken",
      { content: "missing path" },
      { path: null, content: "x" },
      { path: "   ", content: "x" },
      { path: "package.json", content: '{"name":"legacy"}' },
      { path: "app.json", content: "{}" },
    ];
    expect(() =>
      materializeProjectFiles(malformedFiles as unknown as ProjectFile[], {
        name: "Demo App",
        slug: "demo-app",
        packageName: "com.demo.app",
      }),
    ).not.toThrow();

    const materialized = materializeProjectFiles(
      [null, "broken", { content: "missing path" }, { path: "package.json", content: '{"name":"legacy"}' }] as unknown as ProjectFile[],
      { name: "Demo App", slug: "demo-app", packageName: "com.demo.app", updateMetadata: "name" },
    );

    expect(materialized).toEqual([
      {
        path: "app.json",
        content: expect.stringContaining('"slug": "demo-app"'),
      },
      {
        path: "package.json",
        content: expect.stringContaining('"name": "demo-app"'),
      },
    ]);
  });

  it("preserves dynamic Expo config and does not add competing app.json", () => {
    const dynamic = { path: "app.config.ts", content: "export default ({ config }) => ({ ...config, name: process.env.APP_NAME });" };
    expect(materializeProjectFiles([dynamic], { name: "Edited", updateMetadata: "all" })).toEqual([dynamic]);
  });

  it("applies an explicit static rename while keeping platform, architecture and package data", () => {
    const source = { expo: { name: "Old", slug: "old", platforms: ["android", "ios"], newArchEnabled: false, android: { package: "org.app" } } };
    const input = [{ path: "app.json", content: JSON.stringify(source) }];
    expect(materializeProjectFiles(input, { name: "Default Project" })).toEqual(input);
    const [file] = materializeProjectFiles(input, { name: 'Mix "$&" 🎵', slug: "mix", updateMetadata: "name" });
    expect(JSON.parse(file.content)).toEqual({ expo: { ...source.expo, name: 'Mix "$&" 🎵', slug: "mix" } });
  });

});
