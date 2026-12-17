# Claude releases watch

A daily scheduled task ("Claude releases watch", 18:41 America/New_York, fresh session per run) reads Claude release sources and files at most one claude-config issue labelled `claude-releases`. It proposes harness changes as `## Done when` boxes and never edits the harness itself.

- **Release sources:** the Claude Code CHANGELOG, platform.claude.com release notes, anthropic.com/news.
- **Articles:** new URLs are found by diffing `claude.com/sitemap.xml` and `www.anthropic.com/sitemap.xml` (sections `resources/articles`, `resources/guides`, `research`, `news`) against `seen-urls.txt` plus the `Seen URLs` blocks of earlier `claude-releases` issues. Only harness-relevant new URLs are read.
- **Refreshing the baseline:** fold the `Seen URLs` blocks back into `seen-urls.txt` when convenient (`LC_ALL=C sort -u`, one URL per line). Baseline taken 2026-12-17: 994 URLs (all four sections, complete against both sitemaps that day).
