# Code Atlas: write the system narrative

You are documenting a code repository for a developer who has to understand **how the system that
was actually implemented works**: its parts, the steps inside each part, what each step takes in and
produces, and exactly where in the code each step lives. They will click through your narrative in
a viewer: system overview → component → step → the real source lines.

## What you are given

* `.code-atlas/atlas.digest.md`: facts extracted mechanically from the code. Line numbers are exact.
  It lists entry points (scripts that can be run) and which shell lines run them, every function and
  class with its line range, resolved calls between them, CLI options, and file reads/writes.
* `.code-atlas/atlas.json`: the same facts in full (large; search it rather than reading it whole).
* The repository itself: read the README, docs and the source files you need.

## Rules

1. **Describe what the code does, not what it should do.** Every claim about behaviour must come from
   code or documentation you read. If something is unclear, say so in `open_questions`.
2. **Every step cites code.** A code reference is `{"file": "<path from the atlas>", "symbol":
   "<qualname from the atlas>"}`; add `start`/`end` only for a part of a symbol or for code outside any
   symbol (module level, shell lines). Use paths and qualnames exactly as the atlas spells them. The
   references are machine-checked afterwards and wrong ones are flagged in red to the reader.
3. **Follow the data.** For each component and step, name the concrete inputs and outputs: files
   (with the path pattern the code uses, e.g. `512/outputs/<tag>/metrics.csv`), CLI arguments, datasets
   downloaded from the network, models/checkpoints, in-memory objects passed to the next step.
4. **Components = how the system is really organised**, usually 4–10 of them: pipelines, packages, a
   training job, an evaluation, orchestration scripts, a web app. Group by purpose and data flow, not by
   folder alone. Code that is legacy, unused or a test belongs in a small component of its own or is
   mentioned in `open_questions`.
5. **Steps = the order things happen in when the component runs**, usually 3–8 per component. A step
   is something a reader would name ("download catalogue", "associate picks into events", "fit GMPE
   baseline"). Link steps with `next`.
6. **Flows** connect components when the output of one is the input of another; label them with the
   data that moves (file names or objects).
7. Write in **{{LANGUAGE}}**. Keep technical identifiers (file names, functions, flags) as they are.
   Sentences short and concrete; explain domain terms the first time in `glossary`.

## Output

Write ONE JSON file to `.code-atlas/narrative.json` (no comments, UTF-8) with this shape:

```json
{
  "narrative_version": 1,
  "title": "short name of the system",
  "language": "{{LANGUAGE}}",
  "summary": "3-5 sentences: what the system does end to end, with what data, producing what.",
  "how_to_run": [{"command": "bash scripts/run.sh all", "what": "what it runs and where outputs go"}],
  "components": [
    {
      "id": "kebab-case-id",
      "name": "Human name",
      "summary": "1-2 sentences: what this part does",
      "why": "its role in the whole system",
      "inputs":  [{"name": "flatfile CSV", "kind": "file", "detail": "data/gm/shakemap_<tag>.csv, one row per record", "refs": [{"file": "...", "symbol": "..."}]}],
      "outputs": [{"name": "...", "kind": "file|folder|cli-arg|dataset|model|in-memory|network|config|figure", "detail": "...", "refs": []}],
      "code": [{"file": "path", "symbol": "qualname", "note": "main entry"}],
      "steps": [
        {
          "id": "kebab-case-id",
          "name": "Verb phrase",
          "summary": "1-2 sentences",
          "does": ["concrete processing, one item per line, in order"],
          "inputs": [], "outputs": [],
          "code": [{"file": "path", "symbol": "qualname", "note": "what to look at here"}],
          "next": ["id of the following step"],
          "notes": ["caveats, defaults, constants that matter"]
        }
      ]
    }
  ],
  "flows": [{"from": "component-id", "to": "component-id", "label": "data that moves"}],
  "glossary": [{"term": "...", "meaning": "..."}],
  "open_questions": ["things the code does not make clear"]
}
```

When the file is written, reply with one line: the number of components and steps.
