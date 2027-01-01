//! Later rounds use two coordinates. The repair's new lines and the editor's
//! old lines both refer to the immutable commit that entered Code review.
use super::{git::Git, paths, score::Source, Snapshot};
use std::ops::Range;

const INVALID: &str = "Cannot determine the changed lines for this repair review.";

#[derive(Debug)]
struct Hunk {
    old: Range<usize>,
    new: Range<usize>,
}

// Git counts from one for nonempty ranges. A zero-length range is the
// insertion point *after* the named line, including line zero at BOF.
fn span(field: &str) -> Result<Range<usize>, String> {
    let (line, count) = field.split_once(',').unwrap_or((field, "1"));
    let count = count.parse::<usize>().map_err(|_| INVALID)?;
    let line = line.parse::<usize>().map_err(|_| INVALID)?;
    let start = line.checked_sub(usize::from(count != 0)).ok_or(INVALID)?;
    Ok(start..start.checked_add(count).ok_or(INVALID)?)
}

#[derive(Default)]
struct Patch {
    hunks: Vec<Hunk>,
    code: String,
    metadata_changed: bool,
}

impl Patch {
    fn parse(raw: &str) -> Result<Self, String> {
        let mut patch = Self::default();
        let mut lines = raw.split_terminator('\n');
        if raw.is_empty() {
            return Ok(patch);
        }
        if !lines
            .next()
            .is_some_and(|line| line.starts_with("diff --git "))
        {
            return Err(INVALID.into());
        }
        let mut remaining = (0, 0);
        for line in lines {
            if line.starts_with("\\ ") {
                continue; // Git's missing final newline marker.
            }
            if remaining != (0, 0) {
                patch.push_line(line, &mut remaining)?;
            } else if let Some(header) = line.strip_prefix("@@ -") {
                remaining = patch.start_hunk(header)?;
            } else if patch.hunks.is_empty() {
                patch.metadata_changed |= mode_header(line)?;
            } else {
                return Err(INVALID.into());
            }
        }
        if remaining != (0, 0) || (patch.hunks.is_empty() && !patch.metadata_changed) {
            return Err(INVALID.into());
        }
        Ok(patch)
    }

    fn start_hunk(&mut self, header: &str) -> Result<(usize, usize), String> {
        // Drop Git's optional function heading. It can contain unchanged source.
        let (ranges, _) = header.split_once(" @@").ok_or(INVALID)?;
        let (old, new) = ranges.split_once(" +").ok_or(INVALID)?;
        let hunk = Hunk {
            old: span(old)?,
            new: span(new)?,
        };
        let sizes = (hunk.old.len(), hunk.new.len());
        if sizes == (0, 0) {
            return Err(INVALID.into());
        }
        self.code.push_str(&format!("@@ -{ranges} @@\n"));
        self.hunks.push(hunk);
        Ok(sizes)
    }

    fn push_line(&mut self, line: &str, remaining: &mut (usize, usize)) -> Result<(), String> {
        match line.as_bytes().first() {
            Some(b'-') if remaining.0 > 0 => remaining.0 -= 1,
            Some(b'+') if remaining.1 > 0 => remaining.1 -= 1,
            _ => return Err(INVALID.into()),
        }
        paths::text(&line[1..])?;
        self.code.push_str(line);
        self.code.push('\n');
        Ok(())
    }

    fn permits(&self, edits: &Self) -> bool {
        if edits.metadata_changed {
            return false;
        }
        // Walk both ordered lists once. An insertion may touch either edge
        // of a repair, but a replacement must fit entirely within one hunk.
        let mut allowed = self.hunks.iter().peekable();
        for edit in &edits.hunks {
            while allowed.peek().is_some_and(|h| h.new.end < edit.old.start) {
                allowed.next();
            }
            if !allowed
                .peek()
                .is_some_and(|h| h.new.start <= edit.old.start && edit.old.end <= h.new.end)
            {
                return false;
            }
        }
        true
    }
}

impl Snapshot {
    pub(super) fn repair_instructions(&self) -> Option<String> {
        let head = self.repair_head.as_ref()?;
        Some(format!(
            "This is a repair review. Inspect the assigned paths with `git --literal-pathspecs diff -U0 --inter-hunk-context=0 --no-indent-heuristic --diff-algorithm=myers --no-renames --no-ext-diff --no-textconv {} {head} -- <paths>` before editing. Only fix violations introduced or worsened by these hunks. Only the new-side lines of those hunks are editable, including insertion points at deletions. Read other code for context only. Do not change file modes, add, delete or rename files, or refactor unrelated code. If wider edits are necessary, report the blocker. Preserve fixture roles, assertions and previously verified behavior.",
            self.base
        ))
    }
}

fn mode_header(line: &str) -> Result<bool, String> {
    if line.starts_with("index ") || line.starts_with("--- ") || line.starts_with("+++ ") {
        return Ok(false);
    }
    if [
        "old mode ",
        "new mode ",
        "new file mode ",
        "deleted file mode ",
    ]
    .iter()
    .any(|prefix| line.starts_with(prefix))
    {
        return Ok(true);
    }
    Err(INVALID.into())
}

impl Git<'_> {
    fn patch(&self, path: &str, from: &str, to: Option<&str>) -> Result<Patch, String> {
        let mut args = vec![
            "--literal-pathspecs",
            "diff",
            "--unified=0",
            "--inter-hunk-context=0",
            "--no-indent-heuristic",
            "--diff-algorithm=myers",
            "--no-renames",
            "--no-color",
            "--no-textconv",
            "--no-ext-diff",
            "--text",
            from,
        ];
        args.extend(to);
        args.extend(["--", path]);
        Patch::parse(&self.run(&args)?)
    }

    pub(super) fn source(
        &self,
        snap: &Snapshot,
        path: &str,
        body: String,
        revision: Option<&str>,
    ) -> Result<Source, String> {
        if snap.repair_head.is_none() {
            return Ok(Source::File(body));
        }
        if revision.is_none() {
            // A second editor turn must never use a widened score as input.
            self.check_scope(snap, [path], None)?;
        }
        Ok(Source::Patch(self.patch(path, &snap.base, revision)?.code))
    }

    pub(super) fn check_scope<'a>(
        &self,
        snap: &Snapshot,
        changed: impl IntoIterator<Item = &'a str>,
        revision: Option<&str>,
    ) -> Result<(), String> {
        let Some(head) = &snap.repair_head else {
            return Ok(());
        };
        for path in changed {
            if !snap.files.contains_key(path)
                || !self
                    .patch(path, &snap.base, Some(head))?
                    .permits(&self.patch(path, head, revision)?)
            {
                return Err(format!(
                    "Review edits in {path} go outside the repair diff. Inspect the changes before retrying Code review."
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patch(hunks: &str) -> Patch {
        Patch::parse(&format!("diff --git a/f b/f\n--- a/f\n+++ b/f\n{hunks}")).unwrap()
    }

    #[test]
    fn only_hunk_lines_reach_scoring_and_adjacent_replacements_are_rejected() {
        let repair =
            patch("@@ -2 +2,2 @@ unchanged_heading\n-old\n+new\n+extra\n@@ -8 +9 @@\n-x\n+y\n");
        assert!(!repair.code.contains("unchanged_heading"));
        assert!(repair.code.contains("-old\n+new\n+extra"));
        for allowed in [
            "@@ -2,2 +2 @@\n-new\n-extra\n+fixed\n",
            "@@ -1,0 +2 @@\n+before\n",
            "@@ -3,0 +4 @@\n+after\n",
            "@@ -2 +2,2 @@\n-new\n+fixed\n+added\n@@ -9 +10 @@\n-y\n+z\n",
        ] {
            assert!(repair.permits(&patch(allowed)), "{allowed}");
        }
        for denied in [
            "@@ -1 +1 @@\n-outside\n+changed\n",
            "@@ -3,2 +3 @@\n-extra\n-neighbor\n+combined\n",
            "@@ -4,0 +5 @@\n+unrelated\n",
            "@@ -2 +2 @@\n-new\n+ok\n@@ -20 +20 @@\n-guest\n+member\n",
            "old mode 100644\nnew mode 100755\n",
        ] {
            assert!(!repair.permits(&patch(denied)), "{denied}");
        }
    }

    #[test]
    fn deletion_has_only_an_insertion_anchor_and_bad_ranges_fail_closed() {
        let deletion = patch("@@ -1 +0,0 @@\n-old\n\\ No newline at end of file\n");
        assert!(deletion.permits(&patch("@@ -0,0 +1 @@\n+restored\n")));
        assert!(!deletion.permits(&patch("@@ -1 +1 @@\n-next\n+changed\n")));
        for malformed in [
            "@@ -0 +1 @@\n-x\n+y\n",
            "@@ -1 +1,2 @@\n-x\n+y\n",
            "@@ -1 +1 @@\n context\n",
            "@@ -1 +1 @@\n-x\n+bad\0data\n",
            "@@ -1 +18446744073709551615,3 @@\n",
            "Binary files differ\n",
        ] {
            assert!(Patch::parse(&format!("diff --git a/f b/f\n{malformed}")).is_err());
        }
    }
}
