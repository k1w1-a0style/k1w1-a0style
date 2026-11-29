# Phase 2 – Deep Cleanup & Optimization

## Ausgangsstand

- GitHub am 29. November 2026 abgeglichen. `codex` auf `78c8bc33bbfc82dfec13334b3f7a259d51f67234`, `main` auf `94edc03039168afc9bd30d0901ffade163d5b663`. Der Checkout war sauber. Die [Code-CI für den Ausgangscommit](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46137102874) war erfolgreich (Code-Job 87 s).
- Grundlage ist der [vollständig ausgewertete Phase-1-Bericht](PHASE-01-STATUS.md). Die dortigen nativen Nachweise gelten für die damalige APK. Nativer Backup-Import, Abbruch während Speicher- oder Restore-Operationen und externe Integration waren noch offen.
- Baseline: 2.205 versionierte Dateien, 795 unter `docs/`, davon 760 unter `docs/patches/`. Im Verzeichnis `__tests__/` liegen 479 Dateien. GitHub Actions umfasst 15 YAML-Workflows und eine README.
- Einmaliger graphbasierter Index aus versioniertem JS/TS, Expo-/Android-spezifischer Modulauflösung, TypeScript-Auflösung, statischen Imports, Re-Exports, literalen dynamischen Imports, CommonJS und Tests. YAML-Workflow-Inventar separat daraus abgeleitet. App- und Edge-Module: 687 Dateien und 88.876 Zeilen. App-, Test-, Workflow- und Konfigurationseinstiege sowie native/Asset-Referenzen für Löschkandidaten zusätzlich abgeglichen. 0 zyklische Runtime-Komponenten und 2 ausschließlich typbezogene Zyklen im aufgelösten Graph.
- Lokale Baseline unter Node 24.22.3 und npm 11.19.1: 493 Suites, 2.289 Tests, 3 Snapshots, 42,948 s berichtet von Jest. Android-Hermes-Bundle über Expo Export (Produktionsmodus): 10.259.845 Byte. 47 Runtime- und 19 Dev-Abhängigkeiten; npm-Audit 0 kritisch, 0 hoch, 26 moderat, 1 niedrig.
- Das App-Repository meldet in der GitHub-API die Sichtbarkeit `public`. Das separat angelegte [Integrationsrepository](https://github.com/k1w1-a0style/k1w1-integration-tests) ist nachweislich privat und enthält synthetische Testinhalte.

## Arbeit und Verifikation

| Paket | Befund und Umsetzung |
| --- | --- |
| A–C | Ein CI-Lite-Parser und ein gemeinsamer Ergebnisvertrag. Repository und Lauf stammen aus der authentifizierten Artefaktabfrage. Gelieferte Lauf-ID und Ref werden gegen den Lauf beziehungsweise die Auswahl geprüft. Nur die ausgecheckte `source_commit_sha` qualifiziert für persistierte Build-Readiness. Legacy-SHA-Felder bleiben separat lesbar. Artefaktstatus akzeptiert boolesche Werte und historische numerische 0/1. |
| A–B | `materializeProjectData` hatte keine Aufrufer im versionierten Code, in Tests oder in externen Einstiegspunkten des App-Pakets. Entfernt. Interne Slug- und Paketnamen-Helper sind privat. `App.tsx`, alternative Entry-Points sowie CLI-/Workflow-Skripte gelten durch ihre Einstiegspunkte als benutzt. |
| E | Speicherprüfung zählt ASCII-Payloads ohne zweites UTF-8-Array. Der aktive Zustand wird beim Speichern weiter authentifiziert, geparst und validiert. Chat-Legacy-Normalisierung läuft bei Laden und Migration. Speichergrenzen, Generationen, Recovery und Schlüsselvertrag gelten weiter. |
| E–F | Git-Dateivergleich berücksichtigt alle lokalen Pfade für Remote-only, kennzeichnet einen fehlgeschlagenen Remote-Baum und begrenzt parallele Inhaltsabfragen auf vier. Ein geänderter lokaler Stand verwirft laufende Vergleiche. Git-Blob-Hash verwendet die vorhandene SHA-1-Bibliothek und vermeidet den Base64-Rundweg für Text. |
| G | `depcheck` und der redundante Typstub `@types/uuid` aus Manifest und Lockfile entfernt. UUID 13 bringt die eigenen Typen mit. |
| I | Quelltexttests zum doppelten Parser durch Formattests ersetzt. Die Phase-1-Vertragsprüfungen bleiben erhalten. |

Gezielte Checks bis hierher: 5 CI-Lite-/Materialisierungs-Suites mit 70 Tests; 10 Storage-, GitHub- und Diff-Suites mit 56 Tests. Die kombinierte Abschlussverifikation folgt auf dem finalen Stand.

## Externe Abnahmen

- `eas whoami` mit der im Repository verwendeten EAS-CLI 16.32.0 meldete in diesem Checkout `Not logged in`. Die im CI beziehungsweise Expo hinterlegten Zugangsdaten wurden dadurch nicht validiert.
- Im verbundenen Supabase-Projekt sind 46 Migrationen registriert. Die letzte davon ist `20260420120000`. Die Build-Lifecycle-Migration aus Phase 1 ist dort noch ausstehend.
- Supabase Security Advisor meldet vier Warnungen. Der Diagnose-RPC `insert_diagnostic_upload(jsonb)` hat zwei absichtliche Aufruferrollen (`anon` und `authenticated`), die seit Migration `20260320000000` für die bestehende App unterstützt werden. Die beiden Definer-Warnungen müssen gemeinsam betrachtet werden. Ein Rollout über einen separaten, begrenzten Upload-Vertrag braucht einen gestuften Client- und Backendwechsel. Die beiden Auth-Warnungen betreffen Schutz vor geleakten Passwörtern und das MFA-Angebot. Produktive Einstellungen wurden nur gelesen.
