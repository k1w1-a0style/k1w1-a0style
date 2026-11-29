# k1w1-a0style

## Aktueller Repo-Stand

Stand: **2026-11-29 (Patch 788, Deep Cleanup & Optimization)**
Zuletzt abgeschlossen: **Patch 788**

Der [Phase-2-Status](docs/master-work-order/PHASE-02-STATUS.md) dokumentiert Codebereinigung, Messwerte und offene Abnahmen. Der [Phase-1-Status](docs/master-work-order/PHASE-01-STATUS.md) dokumentiert die Code- und Teststände. `npm run release:ready` bündelt die lokalen Prüfungen und kennzeichnet fehlende Live-Nachweise ausdrücklich.

## Schnellstart

```bash
npm ci
npm run typecheck
npm run lint:ci
npm run test:silent
```

## Verifikation / Release (zentral)

```bash
npm run release:ready
```

Ampel-Bedeutung von `release:ready`:
- `🟢 GRUEN`: alle Pflichtchecks bestanden
- `🟡 GELB`: Pflichtchecks bestanden, optionale Live-Checks wurden wegen fehlender ENV geskippt
- `🔴 ROT`: mindestens ein Pflichtcheck fehlgeschlagen

Live-Checks laufen nur mit gesetzter ENV (`EDGE_BASE_URL`, `EDGE_OPERATOR_JWT`):


Direkter Detaillauf (unterliegender Einzelcheck):

```bash
npm run verify:release
```

```bash
EDGE_BASE_URL="https://<project>.supabase.co/functions/v1" EDGE_OPERATOR_JWT="<extern provisionierter build_admin jwt>" npm run release:ready
```

Hinweis: `release:ready` ruft intern auch `verify:release` auf. Der App-Typecheck-Anteil in `verify:release` gilt nur, wenn `node_modules/expo/tsconfig.base.json` vorhanden ist.

## Doku-Navigation (aktive Einstiegspfade)

- [Dokumentations-Index](docs/INDEX.md)
- **Navigator:** [docs/INDEX.md](docs/INDEX.md)
- **Frischer Checkout (Green Path):** [docs/FRESH_CHECKOUT_GREEN_PATH.md](docs/FRESH_CHECKOUT_GREEN_PATH.md)
- **Tests & Verify-Gates:** [docs/TESTING_GUIDE.md](docs/TESTING_GUIDE.md)
- **Aktuelle Review-SoT:** [docs/reviews/Review.md](docs/reviews/Review.md)
- **Release-Readiness-Befund:** [docs/reviews/RELEASE_READINESS_CODEX.md](docs/reviews/RELEASE_READINESS_CODEX.md)
- **Offene Punkte:** [docs/TODO.md](docs/TODO.md)
- **Edge-Vertragsstand:** [docs/EDGE_FUNCTIONS_STATUS.md](docs/EDGE_FUNCTIONS_STATUS.md)

## Historie (append-only)

- [PROJECT_CHECKLOG.md](PROJECT_CHECKLOG.md) — laufende Chronik, nicht operative Single-Source.
- [docs/patches/PATCHLOG_ROOT.md](docs/patches/PATCHLOG_ROOT.md) — Patch-Historie, append-only.
