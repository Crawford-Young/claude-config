# Claude releases watch

A daily scheduled task ("Claude releases watch", 18:41 America/New_York, fresh session per run) reads Claude release sources and files at most one claude-config issue labelled `claude-releases`. It proposes harness changes as `## Done when` boxes and never edits the harness itself.

- **Release sources:** the Claude Code CHANGELOG, platform.claude.com release notes, anthropic.com/news.
- **Articles:** new URLs are found by diffing `claude.com/sitemap.xml` and `www.anthropic.com/sitemap.xml` (sections `resources/articles`, `resources/guides`, `research`, `news`) against `seen-urls.txt` plus the `Seen URLs` blocks of earlier `claude-releases` issues. Only harness-relevant new URLs are read.
- **Refreshing the baseline:** fold the `Seen URLs` blocks back into `seen-urls.txt` (`LC_ALL=C sort -u`, one URL per line) and append `Digest lines` blocks under their `digest.md` heading (never sort the digest), when convenient. Baseline taken 2026-12-17: 994 URLs (all four sections, complete against both sitemaps that day).
- **Digest:** `digest.md` holds one line per article read (takeaway plus what we did about it). Before fetching an article, `grep` the digest; reread only when its takeaway bears directly on the change at hand or the article was updated. Every article read gets a digest line in the same commit or issue (a `Digest lines` block beside `Seen URLs`).
