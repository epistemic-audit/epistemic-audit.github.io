# Epistemic Audit

Epistemic Audit checks the citations in a piece of academic writing. For each cited sentence it asks two questions: does the source exist, and does it say what the sentence claims it says?

Most citation checkers stop at the first question. That catches invented references, but it misses a quieter failure: a real paper cited for something it never said. An abstract reports that X is *associated with* Y, and the summary says X *causes* Y. A result from cell culture becomes a claim about patients. A finding that "warrants further investigation" turns into a cure. These sentences look well sourced, which is exactly why they get through.

The tool grew out of a working paper, *Plausibility Without Warrant*, on how fluent writing can carry claims its evidence doesn't support.

## What it does

Paste a passage with in-text citations, plus the reference list if you have one. For each sentence it:

1. Finds the citation, whether numbered (`[3]`), author–year (`Smith et al., 2020`) or a DOI.
2. Looks the reference up in Crossref and Europe PMC, and checks the title, first author and year. Retracted papers are flagged using Retraction Watch data distributed through Crossref.
3. Fetches the abstract and finds the sentence closest to the claim. That sentence is shown word for word, never paraphrased.
4. Compares the wording of the claim with the wording of the source and reports any shift in strength.

Sentences that state a statistic or a cause without any citation are marked separately.

## Verdicts

Whether the source exists: **source matches**, **metadata error** (the paper exists but a detail such as the year is wrong), **not found**, or **retracted**.

Whether it supports the claim: **warranted**, **overclaimed**, **contradicted**, **not addressed**, or **undetermined**.

"Not found" never means "fabricated". Reports from WHO, Gavi and similar bodies are often missing from scholarly databases. "Undetermined" is used whenever the abstract isn't enough to decide; the tool would rather say so than guess.

The overclaims it currently detects:

| Shift | Example |
| --- | --- |
| Correlation stated as causation | *associated with* → *killed* |
| Population extended | *in vitro* → *patients* |
| Scope extended | one country → *all low-income countries* |
| Hedge removed | *warrants further investigation* → *cures* |
| Effect inflated | *modest* → *dramatically* |

The [method page](https://epistemic-audit.github.io/method.html) has the full definitions.

## Privacy

There is no server, account or database. The text you paste stays in your browser and is never sent anywhere. The only outgoing requests are reference details (title, authors, year, DOI) sent to `api.crossref.org` and `www.ebi.ac.uk` (Europe PMC), and a DOI only to `api.openalex.org`. Visit counts go to GoatCounter (no cookies, never anything you type). You can confirm this in your browser's developer tools under the Network tab.

The page sets a strict Content Security Policy: scripts load only from this site, and network requests are allowed only to those hosts.

## Limitations

- It reads abstracts, not full papers. Evidence that appears only in the body of a paper is missed.
- The checks are rules about wording. An overclaim that changes the meaning without changing the key words will get through. Model-based checks are planned.
- Books, grey literature and non-English papers are often not found.
- English text only for now.
- Verdicts are meant to help a reviewer decide where to look, not to replace the reviewer.

## Running it locally

It is a static site with no build step. Clone the repo and serve the folder:

```
git clone <this repository>
cd epistemic-audit
python3 -m http.server
```

Then open http://localhost:8000. Opening `index.html` directly from disk may not work, because of the Content Security Policy.

To use Crossref's more reliable "polite pool", put a contact email in `CONFIG.contactEmail` at the top of `app.js`.

## Files

| File | Contents |
| --- | --- |
| `index.html` | The checker |
| `method.html` | How verdicts are made |
| `app.js` | Citation parsing, source lookup and the wording rules (`LEX` and `judge()`) |
| `style.css` | Styles |
| `*.woff2`, `OFL.txt` | Outfit, Inter, JetBrains Mono and Manrope, bundled so the page makes no font requests |
## Next steps

- Measure accuracy against a hand-labelled set of claim–citation pairs and publish the data.
- Add an optional natural-language-inference model that runs in the browser.
- Add optional checks by a large language model, using the user's own API key, with every quoted piece of evidence verified against the source text.

## License

The code has no open-source license yet, so please ask before reusing it. The bundled fonts are under the SIL Open Font License (see `OFL.txt`).

Built by Stephanie K.
