# SIS

Read CLAUDE.md for repository development and verification rules.

## Совместимость новых типов ботов

При добавлении или изменении типа бота проверяй его полный жизненный цикл через общие механики SIS: настройки и запуск, позиции и заявки в терминале, линии и метки на графике, закрытие и защиту, историю сделок, статистику карточки и лидерборд, архив с циклами, графиком и логом. Если у типа отдельный движок или таблицы, подключай их к общим представлениям и проверяй, что завершённые сделки попадают в отчёты и архив ровно один раз. Проверяй применимые сценарии на реальном и виртуальном аккаунтах. Если какая-то механика неприменима или ещё отсутствует, укажи это до выкладки.

## Graphify

For architecture and impact questions spanning SIS modules, start with a scoped Graphify lookup when the local CLI is available.

    powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts/sis-graphify.ps1 query "VerifyAccount proxy" --depth 2 --budget 1500
    powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts/sis-graphify.ps1 path VerifyAccount PickForIPs
    powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts/sis-graphify.ps1 explain KlineHub

Use this launcher for SIS Graphify work, including when invoking the graphify skill. It indexes the committed HEAD from pkg, services, migrations, frontend/src and cmd. Semantic extraction is disabled. It refreshes on demand when HEAD changes. Invoke it without arguments to see the output locations.

## Source, Git, and production release tracking

- Before editing or pushing, run `git rev-parse --show-toplevel`, `git status --short --branch`, and `git remote -v`. Confirm the active SIS worktree and branch; do not infer repository state from a parent scratch folder.
- Keep generated production bundles, extracted minified JavaScript, and rollout snapshots as artifacts only. A production hotfix is not complete until its equivalent source change is in the SIS worktree and committed.
- For every production release, record the source commit SHA and the deployed asset/build identifier together. Verify the served asset or deployed version after rollout; a successful Git push alone does not mean production changed.
- Before ending a task, verify the intended commit exists on the remote branch and the SIS worktree is clean. Report separately whether the change was committed, pushed, and deployed.
- If a requested feature exists only in a generated bundle or local release directory, recover it into source first; do not silently treat the bundle as the canonical implementation.

Verify relevant links in the source. Graphify can miss runtime links across HTTP, SQL, interfaces and WebSockets. Inspect the working diff for uncommitted changes.
- The canonical SIS development branch is codex/unified-development. Integrate working-tree changes and reviewed feature-branch changes here before release; do not leave user-requested fixes only in generated bundles, scratch worktrees, or unmerged branches. When retiring a branch, first verify its unique functionality is present on the canonical branch.