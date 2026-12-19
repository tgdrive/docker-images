# PgDog with configurable write functions

Builds the latest upstream PgDog release with the local
`patches/0001-write-function-list.patch`. The reusable `_docker-build.yml`
workflow detects the upstream release tag, checks out that tag, applies the patch,
and uses PgDog's own Dockerfile unchanged.

The patch adds an optional setting:

```toml
[general]
write_function_list = ["pg_notify", "app.publish"]
```

Function names are matched exactly against parsed SQL identifiers:

- `pg_notify` matches unqualified calls and calls qualified with any schema.
- `app.publish` matches only calls explicitly qualified with `app`.
- Unquoted identifiers are normalized to lowercase by PostgreSQL's parser.
  Quoted identifiers are case-sensitive.
- Regexes and wildcards are not supported.
- An empty list preserves upstream routing. Built-in detection of write
  functions, advisory locks, and mutating queries is not replaced.

The setting changes primary/replica classification; it does not change pooling
mode or replace PgDog's LISTEN/NOTIFY handling. Configure `pg_notify` explicitly
when using read splitting, and retain the existing `pub_sub_channel_size` setting.
Manual routing overrides and explicit read-only transactions retain upstream
semantics; the setting does not override them.

The patch includes configuration and routing regression tests, including prepared
statements and nested calls. The publishing workflow builds the patched source
using the upstream Dockerfile; it does not run the test suite.

```sh
git clone https://github.com/pgdogdev/pgdog.git /tmp/opencode/pgdog-build
git -C /tmp/opencode/pgdog-build checkout v0.1.69
git -C /tmp/opencode/pgdog-build apply "$PWD/pgdog/patches/0001-write-function-list.patch"
docker build -t pgdog-write-functions /tmp/opencode/pgdog-build
```

The `pgdog` workflow publishes native amd64/arm64 images and a combined manifest
to `ghcr.io/tgdrive/pgdog`, tagged with the upstream release tag and `latest`.
Like the other image workflows, it checks weekly and supports manual dispatch
with a `force` rebuild option. If the patch no longer applies or the build fails,
publication stops; rebase the patch before retrying. The patch applies to v0.1.69.
No upstream PR is created.
