# 00 — Overview

Stand: **2026-11-24 (Patch 787, Foundation Repair)**

## Zielbild

k1w1-a0style fuehrt Operatoren durch eine stabile Kette:

1. **Repo/Branch setzen**
2. **Verbindungen / Secrets pruefen**
3. **Diagnostics ausfuehren und Fix-Loops schliessen**
4. **Build nur bei gruener Readiness starten**
5. **Status / History / Logs kontrolliert verfolgen**

## Aktueller Repo-Status

- Der [Phase-1-Status](master-work-order/PHASE-01-STATUS.md) enthält den aktuellen Implementierungs- und Abnahmestand.
- produktive Deploy-/Workflow-Flows bleiben explizit ref-gesteuert
- Build-/Workflow-/Artifact-/Keystore-Routen bleiben fail-closed und auth-/scope-gebunden
- Legacy-Functions `trigger-lint`, `check-lint`, `trigger-native-sync`, `check-native-sync`, `native-sync-report`, `native-sync-report-ingest`, `create_codesandbox` sind repo-seitig entfernt

## Source of Truth

- **Repo/Branch:** `projectData.linked*`
- **Build-Readiness:** selection-scoped Diagnostics und explizite Preconditions
- **Build-Laufkontext:** `currentBuild.githubRepo` + `currentBuild.runId`
- **Edge-/Auth-Vertraege:** `docs/EDGE_FUNCTIONS_STATUS.md` und `docs/06-build-readiness.md`
- **Restpunkte / aktueller Stand:** `docs/TODO.md` + `docs/reviews/Review.md`

## Nicht-Ziele dieses Dokuments

- keine Patch-Historie im Detail
- kein Incident-Runbook
- keine Parallel-Review

Dafuer gelten:
- `PROJECT_CHECKLOG.md`
- `docs/patches/PATCHLOG_ROOT.md`
- `docs/runbooks/APP_RUNBOOK.md`
