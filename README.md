# WorkSync

Engineering Team Collaboration and Project Intelligence Platform.

A multi-tenant platform combining project management, real-time collaborative documents, team chat, sprints, GitHub integration, workflow automation, analytics and AI insights.

**Status:** Phases 0 to 15 are built, tested and committed locally (the application, its tests and a production Docker Compose stack; nothing is pushed). Phase 16 (operational readiness: backups, data retention, hardening, operational signals, load and failure drills, CI) is in progress (milestones M0 to M1 approved, M2 backup and restore built and awaiting review); Phase 17 (final documentation, including a full rewrite of this README) is planned. This README is deliberately short until then. For the current state see [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md); to run the production stack see section 3e of the [setup guide](docs/SETUP_GUIDE.md).

## Documentation

- [Roadmap](docs/PROJECT_ROADMAP.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Database design](docs/DATABASE_DESIGN.md)
- [Decisions](docs/DECISIONS.md)
- [Setup guide](docs/SETUP_GUIDE.md)

## Quick start

Requires Node.js 22+, Git and Docker Desktop. Full instructions (including generating your own `JWT_ACCESS_SECRET`) are in the [setup guide](docs/SETUP_GUIDE.md).

```powershell
npm install
copy .env.example .env
docker compose up -d
npm run build:packages
npm run db:migrate
npm run dev
```

Then open http://localhost:5173.
