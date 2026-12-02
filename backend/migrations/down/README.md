# Down migrations

Every migration from 094 on ships a down file here, named `NNN_name.down.sql`
to match its forward file `NNN_name.sql`.

- A down file undoes only what its forward file added or changed, and nothing else.
- Test each pair as up, down, up: apply, roll back, apply again, and the schema must come out the same.
- Migrations 001 to 093 have no down files and are never rolled back.
- Run `npm run db:rollback -- --to <NNN>` to undo every migration numbered above NNN, newest first. It refuses if any of them lacks a down file.
