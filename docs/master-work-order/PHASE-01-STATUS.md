# Phase 1 – Foundation Repair

## Ausgangsstand

- `codex` und `main` auf `94edc03039168afc9bd30d0901ffade163d5b663`, vor Beginn über GitHub verifiziert. Lokaler Checkout sauber.
- GitHub Actions meldet für diesen SHA auf `codex` 0 Läufe. CodeQL-Läufe auf `main` gehören zu diesem SHA, zählen aber nicht als `codex`-CI.
- Expo SDK 54, React Native 0.81.5, Projektminimum Node 20 / npm 10. Lokal Node 24.22.3, npm 11.19.1 und JDK 21. `npm ci` erfolgreich.
- GitHub und Limrun erreichbar. Lokales Android SDK, ADB und Deno fehlen. Supabase-Deployments und produktive Migrationen sind außerhalb des Auftrags.

## Arbeitsstand

| Paket | Status | Befund und nächster Prüfschritt |
| --- | --- | --- |
| A Storage | Lokal geprüft | v2-Generationen mit Rücklesen, Schutz vor veralteten Revisionen, AES-GCM, stabile Projekt-ID und Recovery mit Wiederholung. |
| B Mutationen | Lokal geprüft | KI-Delete und Rename bis zum erneut geladenen verschlüsselten Zustand. Konfliktprüfung, atomare Anwendung, Undo und begrenzter JSON-Merge. |
| C GitHub | Lokal geprüft | Vollständige oder partielle SHA-Snapshots, bestätigtes Mirror, Projektwechsel-Schutz, explizite Branches, konservative Behandlung nicht unterstützter Dateimodi. |
| D CI / Build | Lokal geprüft | Freigaben prüfen den exakten Remote-Commit. Dispatch, atomarer Claim, Ablauf unbeanspruchter Jobs nach 15 Minuten und Zustandsabgleich. |
| E Backend | Lokal geprüft | Scoped-Admin- und Operator-Pfade, Job-Ownership, Repository-Allowlist, Preview-Tokens mit Hash und Ablauf sowie autorisierte Rate-Limits. |
| F Archive / Backup | Lokal geprüft | Konsistenter ZIP-Import und Export, Lesefehler-Schutz, Journal und globale Wiederherstellung auch nach Projektwechsel. |
| G Materialisierung | Lokal geprüft | Statische Änderungen nur bei expliziter Aktion. Dynamische Expo-Konfiguration und die absichtlich gelöschten Dateien bleiben beim Laden erhalten. |
| Abschluss | Code-CI und native Smoke-Tests bestanden | Start und Neustart auf API 29 und 35. Auf API 29 zusätzlich ZIP-Import und -Export, persistierte Dateibearbeitung, Umbenennen und Löschen sowie verschlüsselter Backup-Export. |

## Erstes Arbeitspaket

- Speicher nutzt weiter AsyncStorage. Das Android-Limit von 16 MiB lässt Platz für die aktive und die vorbereitete verschlüsselte Generation mit je 3.8 MB Nutzdaten. AES-GCM authentifiziert die Daten beim Laden. v1-Chunk- und Klartextbestände bleiben lesbar, soweit sie gültig sind. Klartextbestände werden opportunistisch verschlüsselt migriert.
- Dateisystemfehler lösen Recovery aus. Die App aktiviert einen bestätigten Ersatz erst nach erfolgreichem Speichern. ZIP-Importe prüfen vor dem Entpacken Struktur und tatsächliche Deflate-Größen. Die maximale Projektgröße ergibt sich aus dem verschlüsselten Speicherformat. Editor-Änderungen während des Imports führen zur Ablehnung des bereits gestarteten Imports.
- ZIP-Export meldet tatsächliche Dateizahlen, blockiert bekannte Credential-Dateien und erkennt typische eingebettete Zugangsdaten. Gültiger Auth- und Token-Quellcode wird mit exportiert. Allgemeine Inhaltsklassifizierung ist heuristisch.
- Der Archivimport bleibt auf textuelle Projektdateien und bekannte Base64-Assets begrenzt. Größere Projekte erfordern eine eigene native Speicherstrategie und entsprechende Migration.
- Für Stage und Commit liegt ein gezielter Fehlernachweis vor. Die neue Suite war auf der Ausgangslogik 4-mal rot. Der kombinierte eigene Testlauf nach Umsetzung war in 14 Suites mit 127 Tests grün.
- Expo-Bundle für Android exportiert erfolgreich. Der CommonJS-Einstieg von libsodium ist korrigiert. Android verwendet konsistent Hermes, weil das mit React Native 0.81 gelieferte Android-Paket kein von Worklets benötigtes JSC-Tooling bereitstellt. Lokaler Gradle-Wrapper-Download per SHA bestätigt. Gradle kann die Plugin-Repositories in diesem Runner nicht erreichen. Opt-in-Testjob auf `codex` verwendet eine isolierte App-ID ohne Expo Updates.
- npm-Audit vor Reparatur meldete 3 kritische und 18 hohe Einträge. Nach den getesteten Overrides sind beide bei 0. Übrig sind 26 moderate und 1 niedriger Eintrag.


## Verifikation

- `npm run test:silent` am 28. November 2026 mit 493 Suites, 2.289 Tests und 3 Snapshots erfolgreich. Die Suite enthält die vorhandenen E2E-Smokes.
- `npm run verify:release` meldet `OK_WITH_SKIPS`. App- und Edge-Typecheck, Strict, Unused, Doku-, Workflow- und RLS-Guards bestanden. Dem Live-Check fehlen Staging-URL und Operator-JWT.
- `npm run audit:types` und `npm run audit:imports` bestanden. `npm audit` meldet 0 kritisch, 0 hoch, 26 moderat und 1 niedrig.
- Die Build-Job-Migration wurde zusätzlich in einer isolierten PostgreSQL-Instanz mit Legacy-Datensatz, abgelaufener Reservierung, Retry und atomarem Claim ausgeführt. Doppelte Reservierungen, abweichende Commit-SHAs und anonyme Lesezugriffe wurden abgewiesen.
- Die unabhängige Review bestätigte vier Risiken. Explizite ZIP-Verzeichnisse werden akzeptiert. Nach Projektwechsel darf der Rollback globale Daten wiederherstellen und den neuen Projektlink behalten. Vor dem Build wird ein vollständiger Remote-Vergleich nachgewiesen. Ein unbeanspruchter Job läuft aus und ein später Workflow darf ihn nicht mehr beanspruchen.
- Der erste Push nach der Reparatur des Speichers war `33a99f980da324d209dac53ab19021e8f55e5db5`. Er hat den regulären [codex-CI-Lauf](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/45448634133) gestartet. Dessen rote Vertragsassertionen wurden im Zuge der Integration aktualisiert. Die reguläre Code-CI war auf `dabbaf9e7a525f865722b7658e1ba79b172f9042` grün. Der [erste Lauf mit SDK](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46094814965) hat einen Fehler im nativen Gradle-Skript bestätigt. Die Regex für die EAS-Projekt-ID verwendet jetzt gültige Groovy-Syntax. Der [nächste Lauf](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46095273564) bestätigte den JSC-Linkfehler im nativen Worklets-Modul und den grünen regulären CI- und Workflow-Lint-Job. Der [Hermes-Lauf](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46095789120) hat anschließend einen Compiler-ABI-Konflikt in `expo-updates` gezeigt. Kotlin und KSP sind jetzt auf die in React Native 0.81 und Expo SDK 54 verwendete Kombination 2.1.20 / 2.1.20-2.0.1 abgestimmt. Im [folgenden Lauf](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46096656722) lief der verpflichtende native Lint an das bisherige JVM-Metaspace-Limit von 512 MiB. Das Limit wurde auf 1.536 MiB angehoben.

- Die [Code-CI](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46097699909/job/140832763659) auf `4ae9040a` bestätigte 493 Suites, 2.289 Tests und 3 Snapshots. Die [native Prüfung desselben SHA](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46097699909/job/140832763357) erreichte `packageRelease`. Der isolierte Testbuild benötigt für diesen Schritt keine Gradle-Signatur. Der Workflow signiert und verifiziert die erzeugte APK anschließend mit seinem Testschlüssel. Den Folgelauf und das daraus erzeugte Paket verlinkt die [CI-Übersicht für codex](https://github.com/k1w1-a0style/k1w1-a0style/actions/workflows/ci.yml?query=branch%3Acodex).

- Der [Android-Lauf auf `6af0a3b6`](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46099071398) hat eine signierte APK und Patch 787 [als Artefakt veröffentlicht](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46099071398/artifacts/15246501681). Das Android-35-Systemabbild wurde installiert. Der Emulator fand das angelegte AVD nicht. Der Smoke-Schritt verwendet jetzt ein gemeinsames explizites AVD-Verzeichnis, prüft dessen Registrierung und begrenzt ADB-Aufrufe bei einem Startfehler. Der erneute Gerätetest verwendet dieselbe signierte APK.

- Der [erste Wiederholungstest](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46102970152) startete Android 15, installierte die geprüfte APK und zeigte die Activity an. Der UIAutomator-Export blieb drei Mal ohne Ruhephase. Der folgende Smoke prüft den lebenden App-Prozess und die vorderste Activity und sichert für jeden Start einen Screenshot. Das erfasst die sichtbare Oberfläche auch ohne UI-Hierarchie.

- Die [Code-CI für `4496d90b`](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46103319185) meldete 493 Suites, 2.289 Tests und 3 Snapshots erfolgreich. Der [abschließende Android-Starttest](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46103341665) bestätigte Installation, Erststart und Neustart auf Android 15 (API 35) und Android 10 (API 29). Beide Logcat-Dateien enthalten keine `FATAL EXCEPTION`. Die gesichteten Screenshots zeigen die Chat-Oberfläche. Der Wiederholungstest verwendet die signierte APK aus `6af0a3b6` und prüft, dass sich seither ausschließlich CI, das Smoke-Skript und dieser Bericht geändert haben. Der [Nachweis](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46103341665/artifacts/15246835327) enthält Screenshots und Logcat.

- SHA-256 der signierten Test-APK `c2896d48756d53e5a28fc8abdcd8cf5054827e01371fff5de5c956deb853145c`. Signatur, APK-Datei und Commit-Zuordnung wurden geprüft. Die App-ID `com.k1w1.a0style.phase1test` erlaubt die Installation neben der regulären App. Die [Test-APK](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46099071398/artifacts/15246501681) ist im Build-Artefakt enthalten.

- [Native Projektprüfung auf Android 10](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46135664070) mit derselben APK. Der Dateiauswahldialog importierte ein ZIP mit zwei Testdateien. Nach Umbenennen und Löschen bestätigten separate Prozessneustarts den geladenen Dateibestand. Der ZIP-Export erzeugte eine Datei und öffnete den Android-Teildialog. [Screenshots, UI-Hierarchien und Logcat](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46135664070/artifacts/15259617065).
- Die [erweiterte native Prüfung](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46136060901) bestätigte die Ablehnung eines ungültigen ZIPs bei unverändertem Projekt. Ihr [gezielter Folgelauf](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46136629247) verifizierte auf API 29 den gespeicherten Markdown-Text nach Prozessneustart, die Ablehnung einer zu kurzen Backup-Passphrase und den verschlüsselten Export der Config-/Secrets-Testdaten über den Android-Teildialog. [Screenshots, UI-Hierarchien und Logcat](https://github.com/k1w1-a0style/k1w1-a0style/actions/runs/46136629247/artifacts/15259864383).

## Rollout und Grenzen

1. In Staging die Migration `20261124090000_build_dispatch_lifecycle.sql` mit bestehenden Jobs prüfen. Die Build-Edge-Functions und passende Managed Workflows zusammen einführen. Auf den Ziel-Repositories die neue Trigger-Version auf dem Default-Branch bereitstellen, da GitHub dort das `repository_dispatch`-Event auflöst. Anschließend Diagnose und CI-Lite für den gewünschten SHA neu ausführen.
2. `preview_page` vor `save_preview` ausrollen. Bestehende v1-Links laufen regulär ab. Die produktive Datenbank, Edge Functions und Secrets wurden in diesem Auftrag nicht verändert.
3. Der Android-Testbuild hat eine eigene Paket-ID und nutzt das eingebettete JavaScript-Bundle. Automatisierte Code-Tests decken Speicherabbrüche und Backup-Rollback ab. Der native Backup-Import und Abbruch während einer laufenden Speicherung oder Wiederherstellung bleiben offen. GitHub-Schreiboperationen und der Build-Dispatch wurden automatisiert geprüft. Für die Live-Abnahme fehlen isoliertes Repository und Staging-Zugangsdaten.
4. Mirror bleibt bei gefilterten, nicht unterstützten oder unvollständigen Remote-Dateien gesperrt. Statische App-JSON-Dateien übernehmen nur ausdrücklich angeforderte Metadatenänderungen. Dynamische Konfigurationen sind von Hand zu bearbeiten.

## Phase 2 – priorisierte Übergabe

1. Doppelte CI-Lite-Artifact-Parser in `useCiLiteWorkflowHelpers` und `useCiLiteWorkflowArtifactHelpers` sichten und deren Laufzeitimporte vereinheitlichen. Legacy-SHA-Felder auslaufen lassen, sobald aktualisierte Workflow-Templates eingerichtet sind.
2. Unbenutzten Export `materializeProjectData` entfernen, falls externe Aufrufer ausgeschlossen sind. Veraltete Kompatibilität und reine Quelltext-Vertragstests getrennt von verhaltensbasierten Regressionen abbauen.
3. Speicherprofil für große Projekte auf älterem Android messen. Derzeit wird der aktive verschlüsselte Zustand vor einem normalen Commit gelesen und authentifiziert. Bei belegtem Bedarf dateibasierten Speicher oder SQLite mit Migration evaluieren.
4. Workflow- und Patchlog-Dopplungen reduzieren. Moderate Dependencies am Expo-Kompatibilitätspfad prüfen. Native und Staging-Nachweise aus Phase 1 vor einer Release-Freigabe ergänzen.
