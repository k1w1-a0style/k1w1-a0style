# Phase 1 – Foundation Repair

## Ausgangsstand

- `codex` und `main` auf `94edc03039168afc9bd30d0901ffade163d5b663`, vor Beginn über GitHub verifiziert. Lokaler Checkout sauber.
- GitHub Actions meldet für diesen SHA auf `codex` 0 Läufe. CodeQL-Läufe auf `main` gehören zu diesem SHA, zählen aber nicht als `codex`-CI.
- Expo SDK 54, React Native 0.81.5, Projektminimum Node 20 / npm 10. Lokal Node 24.22.3, npm 11.19.1 und JDK 21. `npm ci` erfolgreich.
- GitHub und Limrun erreichbar. Lokales Android SDK, ADB und Deno fehlen. Supabase-Deployments und produktive Migrationen sind außerhalb des Auftrags.

## Arbeitsstand

| Paket | Status | Befund und nächster Prüfschritt |
| --- | --- | --- |
| A Storage | Gezielt verifiziert | v2-Generationen, Rücklesen vor Commit, Schreibreihenfolge, Schutz vor veralteten Snapshots, explizite Recovery und Verschlüsselung ohne Klartext-Fallback. Native Prüfung offen. |
| B Mutationen | In Arbeit | KI, Editor und Diagnose entlang der tatsächlichen Aufrufe prüfen. |
| C GitHub | In Arbeit | Vollständigkeit des Pulls als Voraussetzung für Mirror-Löschungen sichern. |
| D CI / Build | In Arbeit | `ci.yml` ohne Push-Trigger für `codex`; Konflikt der Jest-Optionen in `release_ready.sh` bestätigt. Build-SHA, Dispatch und Auth werden separat geprüft. |
| E Backend | In Arbeit | Preview-Tokens, Autorisierung und Repository-Policy prüfen. |
| F Archive / Backup | In Arbeit | ZIP und Transaktionsrecovery entlang der realen Einstiegspfade prüfen. |
| G Materialisierung | Gezielt verifiziert | Statische Änderungen nur bei expliziter Aktion. Dynamische Expo-Konfiguration und Plattform-/Architektureinstellungen bleiben beim Auflösen des Dateibestands erhalten. |
| Abschluss | Offen | Regression, CI, Android und unabhängige Review. |

## Erstes Arbeitspaket

- Speicher nutzt weiter AsyncStorage. Das Android-Limit von 16 MiB lässt Platz für die aktive und die vorbereitete verschlüsselte Generation mit je 3.8 MB Nutzdaten. AES-GCM authentifiziert die Daten beim Laden. v1-Chunk- und Klartextbestände bleiben lesbar, soweit sie gültig sind. Klartextbestände werden opportunistisch verschlüsselt migriert.
- Dateisystemfehler lösen Recovery aus. Die App aktiviert einen bestätigten Ersatz erst nach erfolgreichem Speichern. ZIP-Importe prüfen vor dem Entpacken Struktur und tatsächliche Deflate-Größen. Die maximale Projektgröße ergibt sich aus dem verschlüsselten Speicherformat. Editor-Änderungen während des Imports führen zur Ablehnung des bereits gestarteten Imports.
- ZIP-Export meldet tatsächliche Dateizahlen, blockiert bekannte Credential-Dateien und erkennt typische eingebettete Zugangsdaten. Gültiger Auth- und Token-Quellcode wird mit exportiert. Allgemeine Inhaltsklassifizierung ist heuristisch.
- Der Archivimport bleibt auf textuelle Projektdateien und bekannte Base64-Assets begrenzt. Größere Projekte erfordern eine eigene native Speicherstrategie und entsprechende Migration.
- Für Stage und Commit liegt ein gezielter Fehlernachweis vor. Die neue Suite war auf der Ausgangslogik 4-mal rot. Der kombinierte eigene Testlauf nach Umsetzung war in 14 Suites mit 127 Tests grün.
- Expo-Bundle für Android exportiert erfolgreich. JSC-Konfiguration und CommonJS-Einstieg von libsodium korrigiert. Lokaler Gradle-Wrapper-Download per SHA bestätigt. Gradle kann die Plugin-Repositories in diesem Runner nicht erreichen. Opt-in-Testjob auf `codex` verwendet eine isolierte App-ID ohne Expo Updates.
- npm-Audit vor Reparatur meldete 3 kritische und 18 hohe Einträge. Nach den getesteten Overrides sind beide bei 0. Übrig sind 26 moderate und 1 niedriger Eintrag.
