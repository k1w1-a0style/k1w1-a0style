// lib/projectMaterializer.ts

import { normalizePath } from "./validators";

import type { ProjectFile, ProjectData } from "../shared/types/project";
export type MaterializeOptions = {
  name?: string;
  slug?: string;
  packageName?: string;
  updateMetadata?: "name" | "package" | "all";
};

type ProjectFileLike = {
  path?: unknown;
  content?: unknown;
};

function isProjectFileLike(file: unknown): file is ProjectFileLike {
  return !!file && typeof file === "object";
}

function readProjectFileContent(file: ProjectFileLike): string {
  return typeof file.content === "string" ? file.content : String(file.content ?? "");
}

/**
 * Resolve a stable file view. Static metadata edits are opt-in and dynamic Expo
 * configuration stays under the user’s control.
 */
export function materializeProjectFiles(
  files: ProjectFile[],
  opts: MaterializeOptions,
): ProjectFile[] {
  const name = (opts.name ?? "").trim();
  const slug = slugify((opts.slug ?? name) || "app");
  const packageName = sanitizeAndroidPackage(opts.packageName ?? "");

  const out: ProjectFile[] = [];
  const map = new Map<string, ProjectFile>();

  for (const f of files ?? []) {
    if (!isProjectFileLike(f)) continue;
    const p = normalizePath(String(f.path ?? ""));
    if (!p) continue;
    const c = readProjectFileContent(f);
    const pf = { path: p, content: c };
    map.set(p, pf);
  }

  const rename = opts.updateMetadata === "name" || opts.updateMetadata === "all";
  const changePackage = opts.updateMetadata === "package" || opts.updateMetadata === "all";
  const packageJson = map.get("package.json");
  if (packageJson && rename) {
    packageJson.content = updateJsonObject(packageJson.content, (pkg) => {
      pkg.name = slug;
    });
  }

  const appJson = map.get("app.json");
  const hasDynamicConfig = map.has("app.config.js") || map.has("app.config.ts");
  if (appJson && !hasDynamicConfig && (rename || changePackage)) {
    appJson.content = updateJsonObject(appJson.content, (config) => {
      // Expo also supports a flat static config. Keep the user's existing layout.
      const expo = isJsonObject(config.expo) ? config.expo : config;
      if (rename) {
        if (name) expo.name = name;
        expo.slug = slug;
      }
      if (changePackage && packageName) {
        expo.android = { ...(isJsonObject(expo.android) ? expo.android : {}), package: packageName };
      }
    });
  }

  if (!appJson && !hasDynamicConfig) {
    const minimal = {
      expo: {
        name: name || "My App",
        slug,
        version: "1.0.0",
        platforms: ["android"],
        newArchEnabled: true,
        android: {
          package: packageName || "com.example.app",
          adaptiveIcon: {
            foregroundImage: "./assets/adaptive-icon.png",
            backgroundColor: "#ffffff",
          },
        },
        icon: "./assets/icon.png",
        splash: {
          image: "./assets/splash.png",
          resizeMode: "contain",
          backgroundColor: "#ffffff",
        },
        assetBundlePatterns: ["**/*"],
      },
    };
    map.set("app.json", {
      path: "app.json",
      content: JSON.stringify(minimal, null, 2),
    });
  }

  // materialize to stable array order
  for (const [p, v] of [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.push({ path: p, content: v.content });
  }
  return out;
}

export function materializeProjectData(project: ProjectData): ProjectData {
  const nextFiles = materializeProjectFiles(project.files, {
    name: project.name,
    slug: project.slug ?? project.name,
    packageName: project.packageName,
  });
  return { ...project, slug: slugify(project.slug ?? project.name), files: nextFiles };
}

// ---------------- helpers ----------------

export function slugify(input: string): string {
  const s = String(input ?? "").trim().toLowerCase();
  const cleaned = s
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "app";
}

// Android package: com.company.app (lowercase, at least 2 segments)
export function sanitizeAndroidPackage(input: string): string {
  const raw = String(input ?? "").trim();
  const lower = raw.toLowerCase();
  const safe = lower.replace(/[^a-z0-9._]/g, "");
  const parts = safe.split(".").filter(Boolean);
  if (parts.length < 2) return "";
  // each segment must start with letter
  const fixed = parts
    .map((p) => (p.match(/^[a-z]/) ? p : `a${p}`))
    .map((p) => p.replace(/_+/g, "_"))
    .join(".");
  return fixed;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function updateJsonObject(raw: string, update: (config: Record<string, unknown>) => void): string {
  try {
    const config: unknown = JSON.parse(raw);
    if (!isJsonObject(config)) return raw;
    const before = JSON.stringify(config);
    update(config);
    return JSON.stringify(config) === before ? raw : JSON.stringify(config, null, 2);
  } catch {
    return raw; // Leave syntax diagnostics and fixes to the editor.
  }
}
