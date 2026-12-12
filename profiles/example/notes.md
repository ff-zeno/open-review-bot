# Example repository profile notes

Create `profiles/<repo-name>/notes.md` (gitignored) to append repository-specific architecture notes,
conventions, or invariants to every finder lane prompt for that repository.

`<repo-name>` is ONLY the repository name, without the `owner/` prefix.
For `acme/example-go-service` in `config/repos.yml`, use `profiles/example-go-service/`, not `profiles/acme/example-go-service/`.

You can also add:
- `profiles/<repo-name>/lanes/<lane>.md` — appended to a specific lane prompt.
- `profiles/<repo-name>/route-rules.yml` — full replacement for `packs/<pack>/route-rules.yml`.
