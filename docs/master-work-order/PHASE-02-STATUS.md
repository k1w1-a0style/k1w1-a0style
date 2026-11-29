# Phase 2 – Deep Cleanup & Optimization

## Ausgangsstand

- GitHub am 29. November 2026 abgeglichen. `codex` auf `78c8bc33bbfc82dfec13334b3f7a259d51f67234`, `main` auf `94edc03039168afc9bd30d0901ffade163d5b663`. Der Checkout war sauber. Die [Code-CI für den Ausgangscommit](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46137102874) war erfolgreich (Code-Job 87 s).
- Grundlage ist der [vollständig ausgewertete Phase-1-Bericht](PHASE-01-STATUS.md). Die dortigen nativen Nachweise gelten für die damalige APK. Nativer Backup-Import, Abbruch während Speicher- oder Restore-Operationen und externe Integration waren noch offen.
- Baseline: 2.205 versionierte Dateien, 795 unter `docs/`, davon 760 unter `docs/patches/`. Im Verzeichnis `__tests__/` liegen 479 Dateien. GitHub Actions umfasst 15 YAML-Workflows und eine README.
- Einmaliger graphbasierter Index aus versioniertem JS/TS, Expo-/Android-spezifischer Modulauflösung, TypeScript-Auflösung, statischen Imports, Re-Exports, literalen dynamischen Imports, CommonJS und Tests. YAML-Workflow-Inventar separat daraus abgeleitet. App- und Edge-Module: 687 Dateien und 88.876 Zeilen. App-, Test-, Workflow- und Konfigurationseinstiege sowie native/Asset-Referenzen für Löschkandidaten zusätzlich abgeglichen. 0 zyklische Runtime-Komponenten und 2 ausschließlich typbezogene Zyklen im aufgelösten Graph.
- Lokale Baseline unter Node 24.22.3 und npm 11.19.1: 493 Suites, 2.289 Tests, 3 Snapshots, 42,948 s berichtet von Jest. Android-Hermes-Bundle über Expo Export (Produktionsmodus): 10.259.845 Byte. 47 Runtime- und 19 Dev-Abhängigkeiten; npm-Audit 0 kritisch, 0 hoch, 26 moderat, 1 niedrig.
- Das App-Repository meldet in der GitHub-API die Sichtbarkeit `public`. Das separate GitHub-Integrationsrepository ist nachweislich privat. Anlage, Änderung, Löschung und Lesen eines früheren Commit-Stands wurden mit synthetischen Dateien über die GitHub-Git-API bestätigt.

## Arbeit und Verifikation

| Paket | Befund und Umsetzung |
| --- | --- |
| A–C | Ein CI-Lite-Parser und ein gemeinsamer Ergebnisvertrag. Repository und Lauf stammen aus der authentifizierten Artefaktabfrage. Gelieferte Lauf-ID und Ref werden gegen den Lauf beziehungsweise die Auswahl geprüft. Nur die ausgecheckte `source_commit_sha` qualifiziert für persistierte Build-Readiness. Legacy-SHA-Felder bleiben separat lesbar. Das Alter eines Ergebnisses beginnt beim GitHub-Laufzeitstempel. Artefaktstatus akzeptiert boolesche Werte und historische numerische 0/1. |
| A–B | `materializeProjectData` hatte keine Aufrufer im versionierten Code, in Tests oder in externen Einstiegspunkten des App-Pakets. Entfernt. Interne Slug- und Paketnamen-Helper sind privat. `App.tsx`, alternative Entry-Points sowie CLI-/Workflow-Skripte gelten durch ihre Einstiegspunkte als benutzt. |
| E | Speicherprüfung zählt ASCII-Payloads ohne zweites UTF-8-Array. Der aktive Zustand wird beim Speichern weiter authentifiziert, geparst und validiert. Chat-Legacy-Normalisierung läuft bei Laden und Migration. Speichergrenzen, Generationen, Recovery und Schlüsselvertrag gelten weiter. |
| E–F | Git-Dateivergleich berücksichtigt alle lokalen Pfade für Remote-only, kennzeichnet einen fehlgeschlagenen Remote-Baum und begrenzt parallele Inhaltsabfragen auf vier. Ein geänderter lokaler Stand verwirft laufende Vergleiche. Git-Blob-Hash verwendet die vorhandene SHA-1-Bibliothek und vermeidet den Base64-Rundweg für Text. |
| G | `depcheck` und der redundante Typstub `@types/uuid` aus Manifest und Lockfile entfernt. UUID 13 bringt die eigenen Typen mit. Babel wurde auf 7.29.16 innerhalb der unterstützten Hauptversion aktualisiert ([Advisory](https://github.com/advisories/GHSA-4x5r-pxfx-6jf8)). Der von ESLint verwendete transitive `@humanfs/node` wurde auf 0.16.8 aktualisiert. |
| F | Der KI-Kontext zählt jeden History- und Dateiabschnitt einzeln und subtrahiert entfallene Abschnitte. Referenztests zeigen identische Eingaben, Ausschnitte und Budget-Hinweise in Planner, Builder und Validator. Die redigierten Dateiinhalte werden beim Rendern des Ausschnitts wiederverwendet. |
| H | Reguläre und manuelle CI nutzen denselben Jest-Einstieg. Der manuelle Lauf sammelt Coverage in derselben Ausführung und behandelt reine Coverage-Abweichungen weiterhin als Warnung. ESLint für das Repo prüft auch die Edge-Dateien. Das [Workflow-Inventar](../../.github/workflows/README.md) dokumentiert alle 15 Workflows. |
| I | Quelltexttests zum doppelten Parser durch Formattests ersetzt. Die produktive Normalisierung in `lib/normalizer.ts` und ihre Verhaltenstests bleiben aktiv. Der ausschließlich durch alte Tests referenzierte Parser `utils/chatJsonUtils.ts` und seine beiden Suites wurden entfernt. Die Phase-1-Vertragsprüfungen bleiben erhalten. |

Gezielte Checks bis hierher: 5 CI-Lite-/Materialisierungs-Suites mit 70 Tests; 10 Storage-, GitHub- und Diff-Suites mit 56 Tests. 6 zusätzliche KI-/Normalisierungs-Suites bestanden mit 53 Tests.

## Externe Abnahmen

- `eas whoami` mit der im Repository verwendeten EAS-CLI 16.32.0 meldete in diesem Checkout `Not logged in`. Der [GitHub-CI-Lauf](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46265042977/job/141353052957) hat anschließend die hinterlegte Anmeldung mit `eas whoami` bestätigt.
- Im verbundenen Supabase-Projekt sind 46 Migrationen registriert. Die letzte davon ist `20260420120000`. Die Build-Lifecycle-Migration aus Phase 1 ist dort noch ausstehend. Mit den relevanten Vorgängermigrationen, Legacy-Job, Rollenzugriff, Commit-Bindung, Einmal-Claim und Retry hat sie lokal unter PostgreSQL 17.5 (PGlite) und in der [isolierten GitHub-CI](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46265042977/job/141353052824) bestanden.
- Supabase Security Advisor meldet vier Warnungen. Der Diagnose-RPC `insert_diagnostic_upload(jsonb)` hat zwei absichtliche Aufruferrollen (`anon` und `authenticated`), die seit Migration `20260320000000` für die bestehende App unterstützt werden. Die beiden Definer-Warnungen müssen gemeinsam betrachtet werden. Ein Rollout über einen separaten, begrenzten Upload-Vertrag braucht einen gestuften Client- und Backendwechsel. Die beiden Auth-Warnungen betreffen Schutz vor geleakten Passwörtern und das MFA-Angebot. Produktive Einstellungen wurden nur gelesen.

## Geprüfte Hotspots

- Preview und GitHub-Sync nutzen bereits Request-Versionen, Abbruchsignale und Scope-Wechsel. Backup und Connections verwenden Journal beziehungsweise Rollback für mehrere Stores. Die großen Workflow-Vorlagen sind an Versionen, eingecheckte YAML-Dateien und externe Ziel-Repositories gebunden. Dateien wurden anhand ihrer Verantwortung bewertet.
- Der Build-Status hat eine Netz-Polling-Instanz im Projektcontroller. Der Timer im Build-Screen aktualisiert die Anzeige. Die vorhandenen Phasen für Reconciliation, Retry und Job-Identität gelten weiter.
- Die Diff-Liste verwendet `FlatList`. Der verbleibende große Project-Context und die Editor-/Preview-Renderlast brauchen eine vergleichbare native Interaktionsmessung für weitere Änderungen. Die beiden Typzyklen im Backup- und Project-Context-Bereich erzeugen im Bundle keine gegenseitige Initialisierung.
- Das aktuelle Storage-Modell bleibt für die vorhandene Größenklasse ausreichend. Die Android-16-MiB-Grenze und der kleinere projektbezogene verschlüsselte Payload-Grenzwert gelten weiterhin. Ein größerer Speicher erfordert ein eigenes Migrations- und Recovery-Konzept mit Parallelbetrieb und Rollback.
- Zwei identische PNGs mit jeweils 1.136.340 Byte bedienen die getrennten Pfade für Standard- und Adaptive-Icon in Projektvorlagen und Diagnose. Die Patch-Historie bleibt über `ARCHIVE_INDEX.md` erreichbar. Aktuelle Workflows stehen in einem Inventar. Der Fortschrittsbericht ist die Referenz für Phase 2.

## Vergleich

| Messwert | Ausgangsstand | Phase 2 |
| --- | ---: | ---: |
| App- und Edge-Code-Dateien | 687 | 686 |
| Zeilen App- und Edge-Code | 88.876 | 88.561 |
| Laufzeit- / Dev-Abhängigkeiten | 47 / 19 | 47 / 17 |
| Aufgelöste Runtime-Zyklen | 0 | 0 |
| Aufgelöste reine Typzyklen | 2 | 2 |
| npm-Audit kritisch / hoch / moderat / niedrig | 0 / 0 / 26 / 1 | 0 / 0 / 24 / 0 |
| Jest-Suites / Tests / Snapshots | 493 / 2.289 / 3 | 491 / 2.276 / 3 |
| Git-Blob-Hash, 286 kB synthetischer Text | 5,308 ms | 1,087 ms |
| KI-Builder-Budget, 200 Nachrichten und 30 Dateien | 3,020 ms | 1,959 ms |
| UTF-8-Länge, 3,8 MB ASCII | 1,607 ms | 1,569 ms |
| Android-Hermes-Bundle, Expo Export im Produktionsmodus | 10.259.845 B | 10.269.279 B |
| Signierte Smoke-APK, arm64-v8a und x86_64 | 78.483.663 B | 78.487.759 B |
| API 29 Activity-Start nach Installation / Prozessneustart | 1.198 / 955 ms | 1.044 / 747 ms |
| API 35 Activity-Start nach Installation / Prozessneustart | 2.859 / 3.241 ms | 2.372 / 2.620 ms |

Die lokalen Mikrobenchmarks verwenden Node 24.22.3 auf einem AMD EPYC 9V45 (x64) und den Median von sieben Messblöcken. Sie messen nur die angegebenen Operationen. Beim Speichern entfällt eine ASCII-Kopie und die Legacy-Chat-Normalisierung des zu validierenden Vorgängerstands. Der Engpass aus Entschlüsselung und Android-IO bleibt ohne Geräteprofil offen. Der GitHub-Diff ist weiterhin auf bis zu 60 Inhaltsabfragen beschränkt und verarbeitet davon bis zu vier gleichzeitig.

Die Android-Startwerte sind einzelne `am start -W`-Messungen auf x86_64-Emulatoren mit Google-APIs-Images und unterschiedlichen GitHub-Runnern. Der erste Phase-2-Lauf meldete auf API 35 auch 4.223 ms. Projektladezeit und vergleichbare Speichermessungen des Ausgangsstands fehlen. Auf API 35 meldete der Wiederholungslauf 130.133 und 125.081 KiB PSS.

## Android-Nachweise

- Die [signierte Test-APK](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46265042977/artifacts/15312547567) enthält App-Code aus `f2e25713383769bfcc41d0898a26d084101b6754`. SHA-256 `05f3c85506cd54ef026c618a9a2758a974c6f5363f76765a2fc4129fac082aa3`, Paket-ID `com.k1w1.a0style.phase1test`. Die späteren Änderungen betreffen Testskripte, Doku, SQL und eine ESLint-Dev-Abhängigkeit.
- Der [Wiederholungslauf mit demselben APK-Hash](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46267202312) bestätigte Start und Neustart, ZIP-Import und Export, persistiertes Umbenennen, Löschen und Bearbeiten sowie verschlüsselten Backup-Export auf API 29 und 35. Das Testskript wartet vor dem Prozessstopp auf eine stabile Dateiliste. Die Wiederholung nach stabilem Löschzustand bestätigte die Persistenz auf beiden APIs.
- Der [fokussierte Lauf auf API 29](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46267857396/job/141361792177) bestätigte die Ablehnung eines beschädigten ZIPs und eines ungültigen Backups, die Ablehnung einer falschen Passphrase, Abbruch im Dateidialog und die Wiederherstellung eines gültigen verschlüsselten Backups. Der Projektbestand blieb erhalten. Für API 35 blieb der vollständige Fehler- und Backup-Import-Pfad im [Dateiauswahldialog](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46267857396/job/141361791984) offen. Ein kontrollierter Abbruch während einer laufenden Android-Speicherung oder einer laufenden Backup-Wiederherstellung bleibt offen. Jest deckt Journal-Rollback und Recovery ab.

## Abschlussprüfungen

- Jest in einer Ausführung mit Coverage: 491 Suites, 2.276 Tests, 3 Snapshots. Coverage 65,00 % Statements, 55,59 % Branches, 64,25 % Funktionen und 67,77 % Zeilen. Die gemeldete Zeit von 27,946 s stammt aus einem Lauf mit Coverage und vorhandenem Cache. Der 42,948-s-Ausgangslauf ohne Coverage ist kein vergleichbarer Laufzeitnachweis.
- `verify:release` meldet `OK_WITH_SKIPS`. App-, Edge-, Strict- und Unused-Typechecks, Doku- und Workflow-Verträge sowie RLS-Guards bestanden. Lint, Import-/Typ-Audits, actionlint und SHA-Pins bestanden. Die Staging-Live-Variablen für den Edge-Vertrag fehlen.
- Der Diff wurde separat gegen Einstiegspunkte, alten Storage, Recovery, Git-Scope, CI-Lite-Freigabe und native Build-Vorbedingungen geprüft. Keine bestätigte kritische oder hohe Regression im lokal geprüften Diff. Eine CodeRabbit-Abnahme liegt nicht vor.
- `npm audit --omit=dev` meldet 18 moderate Befunde. Die verbleibenden Einträge im Gesamt-Audit betreffen überwiegend transitive Expo-, Glob- und Tooling-Pfade. Keine erzwungene Expo- oder RN-Aktualisierung. Der erste Code-CI-Lauf fand einen fehlenden Doku-Satz zum CI-Lite-Folgelauf. Der fokussierte Test und die lokale Vollsuite sind nach der Korrektur grün.

## Isolierte Supabase-Abnahme

- Die frische Supabase-Instanz auf einem GitHub-Runner hat die vollständige Migrationskette nach den Reparaturen eingespielt. Drei historische Migrationen behandeln jetzt Rückgabetypwechsel des Diagnose-RPC beziehungsweise fehlende optionale Legacy-Tabellen. Die Kette ist erneut startbar und die RLS-Härtung bleibt für vorhandene Tabellen wirksam. PGlite reproduzierte die Ausgangsfehler und bestätigte die Übergänge und Berechtigungen. Die betroffenen Migrationsversionen sind in Produktion bereits registriert.
- Im [Stack-Test](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46267751910) war die Build-Job-Tabelle für die Service-Rolle lesbar und für `anon` gesperrt. Der synthetische Operator konnte sich anmelden und seinen Benutzer abfragen. Der Preview-Worker meldete beim Aufruf HTTP 503. Die [Runnersuche nach der Ursache](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46268255885) scheiterte beim Start an HTTP 429 und dem Datenlimit der öffentlichen Image-Registry. Staging-Preview, GitHub-Build-Dispatch, Polling und der vollständige App-End-to-End-Pfad bleiben offen.

## Staging-Rollout und Übergabe

1. Isoliertes Supabase-Staging für Auth, Edge und Preview provisionieren. Dort den Migrationsstand zum Repository abgleichen, die Build-Lifecycle-Migration anwenden und `trigger-eas-build` mit `check-eas-build` aus demselben Stand bereitstellen.
2. Die zusammenpassenden Managed Templates in einem isolierten GitHub-Ziel installieren. `k1w1-triggered-build.yml` muss für `trigger-eas-build-pinned` auf dem Default-Branch des Ziels liegen. Diagnostik und CI-Lite für genau den gewünschten Branch-Head neu erzeugen.
3. `preview_page` vor `save_preview` ausrollen. Normale Login-, Operator- und Service-Pfade getrennt gegen Staging prüfen, Preview-Tokens erzeugen, laden und Ablauf verifizieren. Dann den Read-only-Vertrag mit `npm run edge:check:live` gegen die Staging-URL und einen kurzlebigen Staging-Operator-JWT ausführen.
4. Für den Diagnose-Upload eine Übergangsphase mit begrenztem neuem Vertrag und Support für bestehende Clients vorsehen. Supabase dokumentiert den Schutz vor geleakten Passwörtern ab Pro. Aktivierung zusätzlicher MFA-Methoden und AAL-Prüfungen gehört in die Autorisierungsabnahme. Produktionsrollen, Kosten und Settings wurden bei dieser Prüfung nicht verändert.
5. Danach nach Priorität: kontrollierte native Speicher-/Backup-Abbruchtests und Live-Build-Abnahme, Navigation und Editor-Fluss, Projektverwaltung mit Checkpoints und Offline-Recovery, dann Repo-Deep-Scan, kontextgenauere KI, Aufgabenfortschritt und Diff/Merge. Große Projekte benötigen vorab die Speicherentscheidung und den Migrationsnachweis.
