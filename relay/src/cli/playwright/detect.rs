//! Classify the launcher's arguments without evaluating a shell, reading
//! project files, or matching words in a job title or arbitrary arguments.
use std::path::Path;

const SHELLS: [&str; 3] = ["sh", "bash", "zsh"];

fn name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(key, _)| {
        !key.is_empty() && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
    })
}

fn command<'a>(mut words: &'a [&'a str]) -> &'a [&'a str] {
    while let [first, rest @ ..] = words {
        words = match name(first) {
            "env" | "exec" => rest,
            "xvfb-run" => rest.strip_prefix(&["-a"]).unwrap_or(rest),
            _ if assignment(first) => rest,
            _ => break,
        };
    }
    words
}

// Repeated and comma-separated selectors can combine API and browser tests.
// Only a wholly non-browser selection can bypass a suite's default.
fn non_browser_only(args: &[&str]) -> bool {
    let mut selected = false;
    let mut words = args.iter().copied().peekable();
    while let Some(word) = words.next() {
        let (flag, value) = word
            .split_once('=')
            .map_or((word, None), |(k, v)| (k, Some(v)));
        if !matches!(flag, "--target" | "--project") {
            continue;
        }
        let value = value.or_else(|| words.next()).unwrap_or_default();
        if !value.split(',').all(non_browser) {
            return false;
        }
        // Playwright can take several names after a single --project.
        if flag == "--project" {
            while let Some(project) = words.next_if(|s| !s.starts_with('-')) {
                if !non_browser(project) {
                    return false;
                }
            }
        }
        selected = true;
    }
    selected
}

fn non_browser(name: &str) -> bool {
    matches!(name.trim_matches(['\'', '"']), "api" | "relay")
}

fn package_command<'a>(mut args: &'a [&'a str]) -> &'a [&'a str] {
    while let [first, rest @ ..] = args {
        args = match *first {
            "--" | "-y" | "--yes" | "--no-install" | "--silent" | "--bun" => rest,
            "--cwd" | "-C" | "--dir" | "--prefix" | "--filter" | "-w" | "--workspace" => {
                rest.get(1..).unwrap_or_default()
            }
            "run" | "exec" | "dlx" | "x" => rest,
            _ => break,
        };
    }
    args
}

fn suite_script(script: &str) -> bool {
    if matches!(script, "test:playwright" | "playwright:test") {
        return true;
    }
    let script = script.strip_prefix("test:").unwrap_or(script);
    let Some(suffix) = script.strip_prefix("e2e") else {
        return false;
    };
    suffix.is_empty()
        || suffix.strip_prefix([':', '-']).is_some_and(|target| {
            matches!(
                target,
                "app" | "dashboard" | "web" | "ui" | "browser" | "headed" | "headless"
            )
        })
}

fn is_runner(tool: &str, args: &[&str], package: bool) -> bool {
    let path = Path::new(tool);
    let playwright = name(tool) == "playwright"
        || (package && (tool.starts_with("playwright@") || tool == "@playwright/test"))
        || path.ends_with("playwright/cli.js")
        || path.ends_with("@playwright/test/cli.js");
    if playwright {
        return args.first() == Some(&"test");
    }
    if path.ends_with("e2e/run.sh") {
        return args.is_empty() || args.first() == Some(&"run");
    }
    if name(tool) == "e2e" {
        return args.first() == Some(&"run")
            || (package && args.first().is_none_or(|arg| arg.starts_with('-')));
    }
    package && suite_script(tool)
}

fn launcher(words: &[&str], browser_only: bool) -> bool {
    let [program, rest @ ..] = words else {
        return false;
    };
    let runner = name(program);
    let package = matches!(runner, "npx" | "bunx" | "npm" | "bun" | "pnpm" | "yarn");
    let words = if package {
        package_command(rest)
    } else if SHELLS.contains(&runner) || runner == "node" {
        rest
    } else {
        words
    };
    let [tool, args @ ..] = words else {
        return false;
    };
    if args.iter().any(|a| {
        matches!(
            *a,
            "--list" | "--help" | "-h" | "--version" | "--dry-run" | "--no-run" | "--collect-only"
        )
    }) {
        return false;
    }
    if is_runner(tool, args, package) {
        return !browser_only || !non_browser_only(args);
    }
    !browser_only
        && ((package
            && (*tool == "test"
                || tool.starts_with("test:")
                || matches!(*tool, "e2e:api" | "e2e:relay")))
            || matches!(name(tool), "pytest" | "vitest" | "jest")
            || (matches!(name(tool), "cargo" | "go") && args.first() == Some(&"test")))
}

pub(in crate::cli) fn browser_suite(argv: &[String]) -> bool {
    matches_launcher(argv, true)
}

pub(in crate::cli) fn test_suite(argv: &[String]) -> bool {
    matches_launcher(argv, false)
}

fn matches_launcher(argv: &[String], browser_only: bool) -> bool {
    let words: Vec<_> = argv.iter().map(String::as_str).collect();
    let words = command(&words);
    // Handle a literal shell launcher, optionally after "cd dir &&".
    // Complex shell programs can still opt in explicitly.
    if let [shell, "-c" | "-lc", line, ..] = words {
        if SHELLS.contains(&name(shell)) {
            let tokens: Vec<_> = line.split_ascii_whitespace().take(1025).collect();
            if tokens.len() > 1024 {
                return false;
            }
            let cmd = match tokens.as_slice() {
                ["cd", _, "&&", rest @ ..] => rest,
                other => other,
            };
            return launcher(command(cmd), browser_only);
        }
    }
    launcher(words, browser_only)
}

#[cfg(test)]
mod tests {
    use super::browser_suite;

    #[test]
    fn managed_tests_are_distinct_from_diagnostics_and_browser_reservations() {
        let tests = |s: &str| {
            super::test_suite(&s.split_whitespace().map(str::to_owned).collect::<Vec<_>>())
        };
        for cmd in [
            "e2e/run.sh run --target api",
            "bun test",
            "cargo test --locked",
            "go test ./...",
            "npm run test:unit",
            "pytest",
            "pnpm exec vitest run",
        ] {
            assert!(tests(cmd), "{cmd}");
            assert!(!queued(cmd), "{cmd}");
        }
        for cmd in [
            "cargo test --no-run",
            "pytest --collect-only",
            "echo cargo test",
            "bun run build",
            "playwright test --list",
            "e2e/run.sh logs",
        ] {
            assert!(!tests(cmd), "{cmd}");
        }
    }

    fn queued(command: &str) -> bool {
        browser_suite(
            &command
                .split_ascii_whitespace()
                .map(str::to_owned)
                .collect::<Vec<_>>(),
        )
    }

    #[test]
    fn recognizes_browser_launchers_in_command_position() {
        for command in [
            "playwright test --workers 1",
            "./node_modules/.bin/playwright test --last-failed",
            "node node_modules/@playwright/test/cli.js test",
            "env CI=1 /usr/bin/npx --no-install playwright test",
            "bunx playwright@latest test --project=chromium",
            "npm exec -- playwright test",
            "xvfb-run -a pnpm exec playwright test",
            "yarn playwright test",
            "npm run test:e2e",
            "bun --cwd ui run e2e:dashboard",
            "pnpm --filter web run test:e2e:app",
            "bun run e2e --target dashboard",
            "bunx e2e run --target app",
            "bash e2e/run.sh run --target dashboard --workers 1",
            "./e2e/run.sh run",
            "/tmp/project/e2e/run.sh",
            "bash ./e2e/run.sh run --target=api,dashboard",
            "e2e run --target api --target=app",
            "playwright test --project=api --project chromium",
            "playwright test --project api chromium",
            "bun run test:e2e --project=api --project=firefox",
        ] {
            assert!(queued(command), "{command}");
        }
    }

    #[test]
    fn skips_non_browser_commands_and_non_running_modes() {
        for command in [
            "bash e2e/run.sh run --target api",
            "e2e/run.sh run --target=api,api --target api",
            "e2e/run.sh run --target relay --tag app",
            "bun run test:e2e:relay",
            "npm run e2e:api",
            "npm run test:e2e -- --target=api",
            "npm run test:e2e -- --project api",
            "playwright test --project=api",
            "npx playwright test --list",
            "npx playwright install chromium",
            "playwright show-report",
            "bash e2e/run.sh logs",
            "e2e/run.sh down",
            "bun run build --mode e2e",
            "npm run test:unit -- playwright test",
            "echo npx playwright test",
            "bun test e2e/playwright.test.ts",
            "npm run e2e:report",
            "cat e2e/run.sh run",
            "other-playwright test",
            "sh -c",
            "env",
        ] {
            assert!(!queued(command), "{command}");
        }
    }

    #[test]
    fn matches_literal_shell_commands_without_searching_script_text() {
        for (line, expected) in [
            ("cd dashboard && CI=1 npx playwright test", true),
            ("exec bash e2e/run.sh run --target dashboard", true),
            ("bash e2e/run.sh run --target api", false),
            ("bash e2e/run.sh run --target 'api'", false),
            ("printf '%s' 'playwright test'", false),
            ("echo playwright test", false),
            ("$runner test", false),
        ] {
            assert_eq!(
                browser_suite(&["/bin/bash".into(), "-lc".into(), line.into()]),
                expected,
                "{line}"
            );
        }
    }
}
