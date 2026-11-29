# GitHub Actions

## Workflows für dieses Repository

| Datei | Trigger und Ziel | Aufgaben und Ausgaben |
| --- | --- | --- |
| `ci.yml` | Push auf `main`, `master`, `codex`, `codex-*`. PR auf `main`, `master`, `codex`. Manueller Lauf mit explizitem Ref. | Ruft `ci-core.yml` auf. Markierte Pushes auf `codex` aktivieren isolierten Android-Test, PostgreSQL-Test und EAS-Auth-Prüfung. |
| `ci-core.yml` | Aufruf durch `ci.yml` oder `ci-build.yml`, jeweils mit explizitem Ref. | Eingefrorene npm-Installation, ESLint inklusive Edge-Regeln, App-/Edge-TypeScript, Jest und Expo-Config-Smoke. Manuell erzeugt derselbe Jest-Lauf die Coverage-Ausgabe. Fehler im Test bleiben blockierend. |
| `ci-build.yml` | `trigger-ci` per Repository-Dispatch oder manueller Dispatch mit explizitem Ref. | Validiert den Ref und ruft `ci-core.yml` auf. |
| `workflow-lint.yml` | Relevante Pushes/PRs. Manuell oder `trigger-workflow-lint` mit explizitem Ref. | Gepinntes actionlint, Template-/Edge-/Doku-Verträge und gepinnte Actions. |
| `codeql.yml` | Push/PR für `main` und `master`, wöchentlich oder manuell. | JS-/TS-Analyse mit `security-events: write`. |
| `deploy-supabase-functions.yml` | Manueller Dispatch mit explizitem Ref und konfiguriertem Zielprojekt. | Supabase-Migrationen nach Auswahl und Deployment einer oder aller aktiven Edge Functions. Liefert Deploy-Metadaten. |
| `edge-fn-smoke-test.yml` | Nach erfolgreichem Supabase-Deploy oder manuell. | HTTP-Smokes gegen konfigurierte Edge-Umgebung. |
| `edge-live-contracts.yml` | Manuell mit Ziel-Ref und konfigurierten Live-Credentials. | Edge-Verträge und Operator-Authentifizierung. |

Für normale Repo-CI genügt `contents: read`. Die Auth-Prüfung benötigt nur `EXPO_TOKEN` und ruft `eas whoami` auf. Das Smoke-APK wird auf GitHub gebaut, lokal für den isolierten Test signiert und zusammen mit SHA-Zuordnung, Android-Startzeiten, Speicherwerten, Screenshots und Logcat abgelegt. Die [Testanleitung](../../docs/TESTING_GUIDE.md) nennt die Trigger.

## Workflows für Ziel-Repositories

| Datei | Trigger und Ziel | Aufgaben, Berechtigungen und Ausgaben |
| --- | --- | --- |
| `k1w1-ci-lite.yml` | `trigger-ci-lite` oder manueller Dispatch. Ziel-Ref explizit. | Read-only Lint, Typecheck und Expo-Preflight. Artefakt `ci-lite-logs-*` mit tatsächlich ausgechecktem SHA. |
| `k1w1-ci-lite-autofix.yml` | Manueller bzw. App-Dispatch mit explizitem Branch. | Optionale Änderung auf erlaubtem Branch mit `contents: write`. Liefert `ci-lite-autofix-logs-*` und kann Read-only CI-Lite per `trigger-ci-lite` nachschalten. |
| `k1w1-diagnostics.yml` | Manueller bzw. App-Dispatch mit explizitem Ref. | Read-only Diagnose mit Artefakt `k1w1-diagnostics`. |
| `k1w1-triggered-build.yml` | `trigger-eas-build-pinned` oder manueller Dispatch mit explizitem Ref. | Verwaltet Job-ID und genehmigten Commit, ruft `eas-build.yml` auf. GitHub löst Repository-Dispatch aus dem Default-Branch des Ziels auf. |
| `eas-build.yml` | Manueller Dispatch oder Aufruf durch den Trigger-Workflow. | EAS-Build und Build-Metadaten. `contents: write` ist auf den optionalen Autofix begrenzt, der Build selbst nutzt Leserechte. Preview und Production erfordern ein Lockfile. |
| `eas-link.yml` | Manueller Dispatch mit explizitem Ref. | Expo-Verknüpfung und optionaler Writeback, separat berechtigt. |
| `release-build.yml` | Manueller Dispatch mit explizitem Ref und Profil. | EAS-Release-Build mit APK-Artefakt und eigenen Signaturvorgaben. |

CI-Lite-Chain bleibt bewusst branch-basiert. Der nachgelagerte Lauf korreliert die Job-ID auf dem Zielbranch und protokolliert den ausgecheckten Commit getrennt.

Die App bezieht die Managed Templates aus [shared/workflows](../../shared/workflows). [Build-Readiness](../../docs/06-build-readiness.md) dokumentiert Freigaben und Rollen. Den [Phase-1-Bericht](../../docs/master-work-order/PHASE-01-STATUS.md) und den [Phase-2-Status](../../docs/master-work-order/PHASE-02-STATUS.md) verwendet der Backend-Rollout als Ausgangspunkt.
