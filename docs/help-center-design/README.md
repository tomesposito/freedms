# Help center v1 — solution and visual design (issue #338, Phase 1)

Status: design for Tom's approval. No implementation code ships in this
phase. Phase 2 gets its own brief after Tom approves this design.

Standard: `~/workspace/help-center/HELP-CENTER-STANDARD.md` (Tom, Dec 21, 2026).

## Recommendation in one line

Put the public help center on the marketing site at `freedms.co/help/`, as
static pages built from article source files in this repo, and link to it
from the app and from freedms.co. Do not build it as an app route.

## Where it lives, and why

The help center is public by default. Its readers are mostly not signed in:
a dealer checking freeDMS before the pilot, a new hire learning a task, a
search engine sending someone to an answer. The marketing site already is
that surface:

- `site/` holds the public static pages (index, compare, bhph, and the
  rest). The release tooling in `ops/releases/marketing.mjs` ships an
  explicit page list, rewrites asset names, and guards the pilot links.
  Help pages join that list; no new hosting, no new deploy path.
- An app route (`app.freedms.co`) would put public answers behind the app
  shell, tie article publishing to an app deploy, and mix a public,
  indexable surface into a tenant-scoped product. Articles touch no tenant
  data, no API, and no auth, so none of the app's machinery earns its place
  here. The design says this explicitly: a static help center touches no
  tenant-scoped code, no outbox events, and no money paths.
- The app still links out: a Help item in the app opens
  `freedms.co/help/` in a new tab, and task screens link to their article
  where one exists (Phase 2 lists the first link points; adding them is a
  small app change, reviewed on its own).

Admin-only features get no public article. Their help stays in the admin
surface, per the issue. The article source marks audience on every article
(see below), and the build refuses to publish an `admin` article to the
public center.

## Article storage and format

- One file per article under `site/help/articles/`, named by slug
  (`add-a-vehicle.md`). Source is Markdown with a small front-matter block:
  title (phrased as the task a user would search for), audience (`public`
  or `admin`), who it is for (one line), the deploy that last changed the
  behavior (drives "Last updated"), and two or three related-article slugs.
- Screenshots live beside the article at `site/help/img/<slug>-<step>.png`,
  captured from the real product. Annotated copies sit next to the clean
  originals with an `-annotated` suffix; the article uses the annotated
  copy when a step is not obvious, per the standard.
- A small build step (Node, no new dependency — the repo has no Markdown
  library today and this design does not add one; the step renders the
  limited Markdown the articles use: headings, ordered steps, lists,
  links, images, callouts) turns each source file into a static page under
  `site/help/<slug>.html` using one shared template, and builds the home
  page index from the front matter. Generated pages are release output,
  not hand-edited files. `ops/releases/marketing.mjs` gains the help pages
  in its page list and its tests gain a case that a help page ships and an
  `admin` article does not.
- Why not hand-written HTML per article, like the current site pages: the
  backfill (#339) is dozens of articles, and hand HTML would drift in
  shape. One template keeps every article in the standard's shape.

## The three surfaces

Visual designs for all three are attached to issue #338 as screenshots
(Phase 1 deliverable, built from the current site's look: ink `#0B1F2C`,
accent `#C24E00`, wash background, same nav and type).

1. **Help home** (`freedms.co/help/`): the freeDMS nav, a plain heading
   ("How can we help?"), a search box (see Search below), and article
   groups in the backfill order from the standard: Getting started, then
   the core journeys (Add inventory, Work a lead, Pencil a deal,
   Print/export the deal jacket, Invite your team, AI credits and
   billing), then Billing, accounts, and settings. Each group lists its
   articles by task title. A short "What's new" strip at the bottom links
   to the release notes. Empty groups do not render — a group appears
   when its first article publishes, so the page never shows a section
   with nothing in it.
2. **Article page** (`freedms.co/help/<slug>.html`): task title, the
   one-line who/what, steps in order (one action per step, a screenshot
   where the screen matters), "Last updated" tied to the deploy in the
   front matter, and two or three related articles at the end as real
   links. A left rail repeats the group list so a reader can move to a
   sibling task without going back home. No internal vocabulary: no issue
   numbers, no queue or roadmap words.
3. **Release notes** (`freedms.co/help/release-notes.html`): one entry
   per deploy, newest first, dated, grouped New / Improved / Fixed in
   plain user language. Each item links to its article when one exists.
   An item with no user-visible effect does not appear.

## Release-notes workflow

The sweep drafts the entry as part of every ship report (the help-center
rule in the sweep body), in `site/help/release-notes.md` source form,
before Tom deploys. Tom's deploy publishes the notes with the code they
describe — never after, never ahead. One deploy, one entry, even when a
deploy carries several slices: the entry groups their user-visible items.

## Search and discoverability

- Phase 2 ships a simple on-page filter on the help home (title and
  keyword match over the article index the build already generates; no
  search service, no tracking). Full-text search is a later call, only if
  the article count makes the filter feel thin.
- Articles are public and indexable: each generated page carries the same
  meta/OG treatment as the other site pages, help pages join
  `sitemap.xml`, and article titles are the search phrases users type.
  That is the discoverability play the standard intends.

## How #339 publishes into this

#339 drafts articles in the standard's backfill order, starting with
Getting started. Each article lands as one source file plus its
screenshots, in the format above, and appears on the home page under its
group as soon as it merges — no extra wiring per article. #339 can draft
ahead of Phase 2; the drafts wait as source files until the template and
build step exist.

## What Phase 2 builds (after approval)

1. The shared article template, the Markdown build step, and the
   `marketing.mjs` page-list/test changes.
2. The help home, one sample article end to end (Getting started), and
   the release-notes page seeded from the deploys already shipped.
3. Links: freedms.co nav and footer gain Help; the app gains a Help link
   out to the center.
4. README/docs screenshots refresh only if the app link changes a screen
   the README shows; the help pages themselves live on the site, not in
   the app screenshots.

Tests: full `npm test` plus the ops/releases suites
(`python3 -m unittest discover -s ops/releases -p 'test_*.py'` and
`node --test ops/releases/test_*.mjs`), and a screenshot tour of the
three surfaces against a local marketing build.

## Open questions for Tom

1. Domain/path: `freedms.co/help/` (recommended) vs a `help.freedms.co`
   subdomain. The path needs no new DNS or certificate; a subdomain is
   the more common help-center shape but adds both.
2. Search: the simple title/keyword filter for v1 (recommended), or hold
   search until full-text is worth it?
3. Release-notes history: seed the page from deploys already shipped
   (recommended, back to the Dec 18, 2026 deploy), or start the page at
   the next deploy?

## Persona/journey impact

Touches all dealer personas (`freeDMS-personas-*.md`) as readers, and the
adoption journeys in `freeDMS-journeys-01` (adopt and sell): the center
shortens the first-run path — sign up, first setup, first outcome — that
#339's getting-started articles document. No existing journey steps
change; this adds a support surface alongside them. Flagged for the
Monday persona/journey review. Persona/journey files are not edited by
this build.

## Prediction

None — no readable metric. A design has no user-visible surface to
measure. Phase 2 seals one if a readable source exists by then (article
coverage against the core journeys is the likely candidate).
