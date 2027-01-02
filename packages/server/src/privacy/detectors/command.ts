import type { PrivacyCommandPolicyRule } from "@model-proxy/contracts/schemas/privacy.ts";

export interface ParsedSimpleCommand {
  argv: string[];
  env: Record<string, string>;
  redirects: string[];
  pipelineIndex: number;
  raw: string;
}

export interface ParsedShellCommand {
  ok: true;
  raw: string;
  commands: ParsedSimpleCommand[];
  pipelines: string[][];
  complex: string[];
}

export interface ParsedShellError {
  ok: false;
  raw: string;
  reason: string;
}

export type ParsedShell = ParsedShellCommand | ParsedShellError;

export interface CommandPolicyFinding {
  ruleId: string;
  reason: string;
  action: "block" | "audit";
  command?: string;
}

type Token = { type: "word"; value: string } | { type: "op"; value: string };

interface TokenizeResult {
  tokens: Token[];
  substitutions: string[];
  complex: string[];
  error?: string;
}

const OPERATORS = [
  "&>>",
  "<<<",
  "&&",
  "||",
  ">>",
  "<<",
  ">&",
  "<&",
  "&>",
  ";;",
  "|&",
  "|",
  "&",
  ";",
  "(",
  ")",
  "<",
  ">",
  "\n",
];

function findMatchingParen(input: string, openIndex: number): number {
  let depth = 0;
  let quote: "'" | '"' | undefined;
  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i]!;
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "#") {
      const prev = i === 0 ? " " : input[i - 1]!;
      if (/\s/.test(prev) || prev === "(" || prev === ";") {
        while (i < input.length && input[i] !== "\n") i++;
        continue;
      }
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function tokenizeShell(input: string): TokenizeResult {
  const tokens: Token[] = [];
  const substitutions: string[] = [];
  const complex: string[] = [];
  let word = "";
  let hasWord = false;
  let quote: "'" | '"' | undefined;
  let ansiC = false;

  const flushWord = (): void => {
    if (!hasWord) return;
    tokens.push({ type: "word", value: word });
    word = "";
    hasWord = false;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;

    if (quote === "'") {
      if (ansiC && ch === "\\") {
        const next = input[i + 1];
        if (next !== undefined) {
          if (next === "x" && /^[0-9a-fA-F]{2}$/.test(input.slice(i + 2, i + 4))) {
            word += String.fromCharCode(Number.parseInt(input.slice(i + 2, i + 4), 16));
            hasWord = true;
            i += 3;
            continue;
          }
          if (next === "n") {
            word += "\n";
            hasWord = true;
            i++;
            continue;
          }
          if (next === "r") {
            word += "\r";
            hasWord = true;
            i++;
            continue;
          }
          if (next === "t") {
            word += "\t";
            hasWord = true;
            i++;
            continue;
          }
          if (next === "\\") {
            word += "\\";
            hasWord = true;
            i++;
            continue;
          }
          if (next === "'") {
            word += "'";
            hasWord = true;
            i++;
            continue;
          }
          if (next === '"') {
            word += '"';
            hasWord = true;
            i++;
            continue;
          }
          word += next;
          hasWord = true;
          i++;
          continue;
        }
      }
      if (ch === "'") {
        quote = undefined;
        ansiC = false;
      } else {
        word += ch;
        hasWord = true;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
        continue;
      }
      if (ch === "\\") {
        const next = input[i + 1];
        if (next === "\n") {
          i++;
          continue;
        }
        if (next !== undefined) {
          word += next;
          hasWord = true;
          i++;
        }
        continue;
      }
      if (ch === "$" && input[i + 1] === "(") {
        const close = findMatchingParen(input, i + 1);
        if (close < 0)
          return { tokens, substitutions, complex, error: "unterminated command substitution" };
        substitutions.push(input.slice(i + 2, close));
        complex.push("command substitution");
        word += "$()";
        hasWord = true;
        i = close;
        continue;
      }
      if (ch === "`") {
        const close = findUnescapedBacktick(input, i + 1);
        if (close < 0)
          return { tokens, substitutions, complex, error: "unterminated backtick substitution" };
        substitutions.push(input.slice(i + 1, close));
        complex.push("backtick substitution");
        word += "``";
        hasWord = true;
        i = close;
        continue;
      }
      word += ch;
      hasWord = true;
      continue;
    }

    if (ch === "$" && (input[i + 1] === "'" || input[i + 1] === '"')) {
      quote = input[i + 1] as "'" | '"';
      ansiC = input[i + 1] === "'";
      hasWord = true;
      i++;
      continue;
    }

    if (ch === "$" && (input.startsWith("$IFS", i) || input.startsWith("${IFS}", i))) {
      flushWord();
      i += input.startsWith("${IFS}", i) ? 5 : 3;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
      continue;
    }

    if (ch === "\\") {
      const next = input[i + 1];
      if (next === "\n") {
        i++;
        continue;
      }
      if (next !== undefined) {
        word += next;
        hasWord = true;
        i++;
      }
      continue;
    }

    if (ch === "#" && !hasWord) {
      while (i < input.length && input[i] !== "\n") i++;
      i--;
      continue;
    }

    if (ch === "$" && input[i + 1] === "(") {
      const close = findMatchingParen(input, i + 1);
      if (close < 0)
        return { tokens, substitutions, complex, error: "unterminated command substitution" };
      substitutions.push(input.slice(i + 2, close));
      complex.push("command substitution");
      word += "$()";
      hasWord = true;
      i = close;
      continue;
    }

    if (ch === "`") {
      const close = findUnescapedBacktick(input, i + 1);
      if (close < 0)
        return { tokens, substitutions, complex, error: "unterminated backtick substitution" };
      substitutions.push(input.slice(i + 1, close));
      complex.push("backtick substitution");
      word += "``";
      hasWord = true;
      i = close;
      continue;
    }

    if ((ch === "<" || ch === ">") && input[i + 1] === "(") {
      const close = findMatchingParen(input, i + 1);
      if (close < 0)
        return { tokens, substitutions, complex, error: "unterminated process substitution" };
      substitutions.push(input.slice(i + 2, close));
      complex.push("process substitution");
      word += `${ch}()`;
      hasWord = true;
      i = close;
      continue;
    }

    if (ch === "<" && input[i + 1] === "<" && input[i + 2] !== "<") {
      return {
        tokens,
        substitutions,
        complex,
        error: "heredoc is not supported by the conservative parser",
      };
    }

    if (/\s/.test(ch) && ch !== "\n") {
      flushWord();
      continue;
    }

    const op = OPERATORS.find((candidate) => input.startsWith(candidate, i));
    if (op !== undefined) {
      flushWord();
      tokens.push({ type: "op", value: op });
      i += op.length - 1;
      continue;
    }

    word += ch;
    hasWord = true;
  }

  if (quote !== undefined) {
    return { tokens, substitutions, complex, error: "unterminated quote" };
  }
  flushWord();
  return { tokens, substitutions, complex };
}

function findUnescapedBacktick(input: string, from: number): number {
  for (let i = from; i < input.length; i++) {
    if (input[i] === "\\") {
      i++;
      continue;
    }
    if (input[i] === "`") return i;
  }
  return -1;
}

function basename(value: string): string {
  const slash = value.lastIndexOf("/");
  return slash >= 0 ? value.slice(slash + 1) : value;
}

function isEnvAssignment(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(value);
}

const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "in",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
  "select",
  "function",
  "{",
  "}",
  "!",
]);

const KNOWN_ENV = new Set(["HOME", "PATH", "PWD", "USER", "SHELL", "TMPDIR", "IFS"]);

function expandShellWord(word: string, vars: Record<string, string>): string {
  return word.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare ?? "";
      if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name]!;
      if (KNOWN_ENV.has(name)) return match;
      return "";
    },
  );
}

function normalizeGlobWord(word: string): string {
  return word.replace(/\[([^\]]+)\]/g, (_match, chars: string) => chars[0] ?? "");
}

function parseTokens(
  tokens: Token[],
  raw: string,
  substitutions: string[],
  complex: string[],
  depth: number,
): ParsedShell {
  if (depth > 5) return { ok: false, raw, reason: "command nesting too deep" };
  const commands: ParsedSimpleCommand[] = [];
  const pipelines: string[][] = [];
  let currentPipeline: string[] = [];
  let pipelineIndex = 0;
  let argv: string[] = [];
  let env: Record<string, string> = {};
  let redirects: string[] = [];
  let pendingRedirect = false;
  let pendingHereString = false;
  const shellVars: Record<string, string> = {};

  const finishCommand = (): void => {
    if (argv.length === 0 && redirects.length > 0) {
      commands.push({
        argv: ["redirect"],
        env,
        redirects,
        pipelineIndex,
        raw: "redirect " + redirects.join(" "),
      });
      currentPipeline.push("redirect");
      env = {};
      redirects = [];
      pendingRedirect = false;
      pendingHereString = false;
      return;
    }
    if (argv.length === 0) {
      env = {};
      redirects = [];
      pendingRedirect = false;
      pendingHereString = false;
      return;
    }
    const command: ParsedSimpleCommand = {
      argv,
      env,
      redirects,
      pipelineIndex,
      raw: argv.join(" "),
    };
    commands.push(command);
    currentPipeline.push(basename(argv[0]!));
    argv = [];
    env = {};
    redirects = [];
    pendingRedirect = false;
    pendingHereString = false;
  };

  const finishPipeline = (): void => {
    finishCommand();
    if (currentPipeline.length > 0) {
      pipelines.push(currentPipeline);
      currentPipeline = [];
      pipelineIndex++;
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.type === "word") {
      if (pendingRedirect) {
        redirects.push(token.value);
        if (pendingHereString) {
          substitutions.push(token.value);
          pendingHereString = false;
        }
        pendingRedirect = false;
        continue;
      }
      if (argv.length === 0 && SHELL_KEYWORDS.has(token.value)) {
        continue;
      }
      if (argv.length === 0 && isEnvAssignment(token.value)) {
        const eq = token.value.indexOf("=");
        const name = token.value.slice(0, eq);
        const value = expandShellWord(token.value.slice(eq + 1), shellVars);
        env[name] = value;
        shellVars[name] = value;
        continue;
      }
      const expanded = expandShellWord(token.value, shellVars);
      if (argv.length === 0) {
        argv.push(normalizeGlobWord(expanded));
      } else {
        argv.push(expanded);
      }
      continue;
    }

    const op = token.value;
    if (op === "|" || op === "|&") {
      finishCommand();
      continue;
    }
    if (op === "||" || op === "&&" || op === ";" || op === "&" || op === "\n") {
      finishPipeline();
      continue;
    }
    if (op === "(" || op === ")") {
      complex.push("subshell");
      finishPipeline();
      continue;
    }
    if (
      op === ">" ||
      op === ">>" ||
      op === "<" ||
      op === "<<<" ||
      op === ">&" ||
      op === "<&" ||
      op === "&>" ||
      op === "&>>"
    ) {
      if (argv.length > 0 && /^\d+$/.test(argv[argv.length - 1]!)) {
        argv.pop();
      }
      pendingRedirect = true;
      pendingHereString = op === "<<<";
      continue;
    }
    finishPipeline();
  }
  finishPipeline();

  const expanded: ParsedSimpleCommand[] = [];
  const expandedPipelines: string[][] = pipelines.map((pipeline) => [...pipeline]);
  const pending: ParsedSimpleCommand[] = [...commands];
  let nestedError: string | undefined;
  let iterations = 0;

  const appendPipelineName = (command: ParsedSimpleCommand): void => {
    const pipeline = expandedPipelines[command.pipelineIndex];
    if (pipeline === undefined) return;
    const name = basename(command.argv[0] ?? "");
    if (name.length > 0 && pipeline[pipeline.length - 1] !== name) pipeline.push(name);
  };

  const addExpanded = (command: ParsedSimpleCommand, appendPipeline: boolean): void => {
    expanded.push(command);
    if (appendPipeline) appendPipelineName(command);
  };

  const addNested = (nestedRaw: string, parentPipeline: number): void => {
    const nested = parseShellCommandInternal(nestedRaw, depth + 1);
    if (!nested.ok) {
      complex.push("nested parse failed: " + nested.reason);
      nestedError = nested.reason;
      return;
    }
    for (const command of nested.commands) {
      pending.push({ ...command, pipelineIndex: parentPipeline });
    }
    for (const pipeline of nested.pipelines) {
      expandedPipelines.push(pipeline);
    }
  };

  const skipOptions = (args: string[], optionsWithValue: Set<string>): number => {
    let index = 0;
    while (index < args.length) {
      const arg = args[index]!;
      if (arg === "--") {
        index++;
        break;
      }
      if (!arg.startsWith("-")) break;
      if (optionsWithValue.has(arg)) {
        index += 2;
        continue;
      }
      index++;
    }
    return index;
  };

  for (const substitution of substitutions) {
    addNested(substitution, pipelineIndex);
  }

  while (pending.length > 0 && iterations < 400) {
    iterations++;
    const command = pending.shift()!;
    addExpanded(command, false);
    const argv0 = basename(command.argv[0] ?? "");
    const args = command.argv.slice(1);

    if (["bash", "sh", "zsh", "dash", "ksh"].includes(argv0)) {
      const cIndex = args.findIndex(
        (arg) => arg === "-c" || arg === "--command" || /^-[A-Za-z]*c$/.test(arg),
      );
      if (cIndex >= 0 && args[cIndex + 1] !== undefined) {
        addNested(args[cIndex + 1]!, command.pipelineIndex);
      } else {
        const attached = args.find((arg) => /^-[A-Za-z]*c.+/.test(arg));
        if (attached !== undefined) {
          const commandIndex = attached.indexOf("c");
          addNested(attached.slice(commandIndex + 1), command.pipelineIndex);
        }
      }
    }
    if (argv0 === "eval" && args.length > 0) {
      addNested(args.join(" "), command.pipelineIndex);
    }
    if (argv0 === "su") {
      const cIndex = args.findIndex((arg) => arg === "-c" || arg === "--command");
      if (cIndex >= 0 && args[cIndex + 1] !== undefined) {
        addNested(args[cIndex + 1]!, command.pipelineIndex);
      }
    }
    if (argv0 === "env") {
      const index = skipOptions(
        args,
        new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-P"]),
      );
      let start = index;
      while (start < args.length && isEnvAssignment(args[start]!)) start++;
      if (start < args.length) {
        const generated: ParsedSimpleCommand = {
          argv: args.slice(start),
          env: command.env,
          redirects: command.redirects,
          pipelineIndex: command.pipelineIndex,
          raw: args.slice(start).join(" "),
        };
        addExpanded(generated, true);
        pending.push(generated);
      }
    }
    if (
      ["command", "builtin", "exec", "nohup", "time", "setsid", "busybox", "toybox"].includes(argv0)
    ) {
      let index = 0;
      while (index < args.length && args[index]!.startsWith("-")) {
        if (argv0 === "exec" && args[index] === "-a") index += 2;
        else index++;
      }
      if (argv0 === "busybox" || argv0 === "toybox") index = 0;
      if (index < args.length) {
        const generated: ParsedSimpleCommand = {
          argv: args.slice(index),
          env: command.env,
          redirects: command.redirects,
          pipelineIndex: command.pipelineIndex,
          raw: args.slice(index).join(" "),
        };
        addExpanded(generated, true);
        pending.push(generated);
      }
    }
    if (argv0 === "nice" || argv0 === "ionice" || argv0 === "stdbuf") {
      const index = skipOptions(args, new Set(["-n", "-c", "-p", "-i", "-o", "-e"]));
      if (index < args.length) {
        const generated: ParsedSimpleCommand = {
          argv: args.slice(index),
          env: command.env,
          redirects: command.redirects,
          pipelineIndex: command.pipelineIndex,
          raw: args.slice(index).join(" "),
        };
        addExpanded(generated, true);
        pending.push(generated);
      }
    }
    if (argv0 === "timeout") {
      const index = skipOptions(args, new Set(["-s", "-k", "--signal", "--kill-after"]));
      const commandIndex = index + 1;
      if (commandIndex < args.length) {
        const generated: ParsedSimpleCommand = {
          argv: args.slice(commandIndex),
          env: command.env,
          redirects: command.redirects,
          pipelineIndex: command.pipelineIndex,
          raw: args.slice(commandIndex).join(" "),
        };
        addExpanded(generated, true);
        pending.push(generated);
      }
    }
    if (argv0 === "sudo" || argv0 === "doas") {
      const index = skipOptions(
        args,
        new Set([
          "-u",
          "-g",
          "-p",
          "-C",
          "-h",
          "-U",
          "-r",
          "-t",
          "-T",
          "--user",
          "--group",
          "--prompt",
          "--chdir",
          "--host",
          "--other-user",
          "--role",
          "--type",
          "--command-timeout",
        ]),
      );
      if (index < args.length) {
        const generated: ParsedSimpleCommand = {
          argv: args.slice(index),
          env: command.env,
          redirects: command.redirects,
          pipelineIndex: command.pipelineIndex,
          raw: args.slice(index).join(" "),
        };
        addExpanded(generated, true);
        pending.push(generated);
      }
    }
    if (argv0 === "xargs") {
      const index = skipOptions(
        args,
        new Set([
          "-I",
          "-n",
          "-P",
          "-d",
          "-L",
          "-s",
          "-E",
          "-a",
          "--max-args",
          "--max-procs",
          "--delimiter",
          "--max-lines",
          "--max-chars",
          "--eof",
          "--arg-file",
          "--replace",
        ]),
      );
      if (index < args.length) {
        const generated: ParsedSimpleCommand = {
          argv: args.slice(index),
          env: command.env,
          redirects: command.redirects,
          pipelineIndex: command.pipelineIndex,
          raw: args.slice(index).join(" "),
        };
        addExpanded(generated, true);
        pending.push(generated);
      }
    }
    if (argv0 === "-exec" || argv0 === "-execdir") {
      if (args.length > 0) {
        const generated: ParsedSimpleCommand = {
          argv: args,
          env: command.env,
          redirects: command.redirects,
          pipelineIndex: command.pipelineIndex,
          raw: args.join(" "),
        };
        addExpanded(generated, true);
        pending.push(generated);
      }
    }
    if (argv0 === "find") {
      for (let i = 0; i < args.length; i++) {
        if (args[i] !== "-exec" && args[i] !== "-execdir") continue;
        const nestedArgs: string[] = [];
        for (let j = i + 1; j < args.length; j++) {
          if (args[j] === ";" || args[j] === "+") break;
          nestedArgs.push(args[j]!);
        }
        if (nestedArgs.length > 0) {
          const generated: ParsedSimpleCommand = {
            argv: nestedArgs,
            env: command.env,
            redirects: command.redirects,
            pipelineIndex: command.pipelineIndex,
            raw: nestedArgs.join(" "),
          };
          addExpanded(generated, true);
          pending.push(generated);
        }
      }
    }
  }

  if (nestedError !== undefined) {
    return { ok: false, raw, reason: "nested command parse failed: " + nestedError };
  }

  return {
    ok: true,
    raw,
    commands: expanded,
    pipelines: expandedPipelines,
    complex: [...new Set(complex)],
  };
}

function parseShellCommandInternal(input: string, depth: number): ParsedShell {
  const tokenized = tokenizeShell(input);
  if (tokenized.error !== undefined) {
    return { ok: false, raw: input, reason: tokenized.error };
  }
  return parseTokens(tokenized.tokens, input, tokenized.substitutions, tokenized.complex, depth);
}

export function parseShellCommand(input: string): ParsedShell {
  return parseShellCommandInternal(input, 0);
}

function hasFlag(args: string[], flag: string): boolean {
  if (flag.startsWith("--")) {
    return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
  }
  if (flag.startsWith("-") && flag.length === 2) {
    const letter = flag[1]!;
    return args.some(
      (arg) =>
        arg === flag ||
        (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes(letter)),
    );
  }
  return args.includes(flag);
}

function normalizePathArg(arg: string): string {
  if (arg.startsWith("of=")) return `of=${normalizePathArg(arg.slice(3))}`;
  if (arg === "${HOME}") return "$HOME";
  if (arg.startsWith("${HOME}/")) return normalizePathArg(`$HOME${arg.slice(7)}`);
  if (arg === "~" || arg.startsWith("~/") || /^~[A-Za-z0-9._-]+(?:\/|$)/.test(arg)) {
    const slash = arg.indexOf("/");
    const prefix = slash >= 0 ? arg.slice(0, slash) : arg;
    const rest = slash >= 0 ? arg.slice(slash) : "";
    const stack: string[] = [];
    for (const part of rest.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(part);
    }
    return stack.length === 0 ? prefix : `${prefix}/${stack.join("/")}`;
  }
  if (arg === "$HOME" || arg.startsWith("$HOME/")) {
    const rest = arg.slice(5);
    const stack: string[] = [];
    for (const part of rest.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(part);
    }
    return stack.length === 0 ? "$HOME" : `$HOME/${stack.join("/")}`;
  }
  const absolute = arg.startsWith("/");
  const parts = arg.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else if (!absolute) stack.push("..");
      continue;
    }
    stack.push(part);
  }
  if (absolute) return stack.length === 0 ? "/" : `/${stack.join("/")}`;
  return stack.length === 0 ? "." : stack.join("/");
}

function pathMatches(arg: string, pattern: string): boolean {
  const normalizedArg = normalizePathArg(arg);
  if (pattern.startsWith("of=")) return normalizedArg.startsWith(pattern);
  if (pattern === "/") return normalizedArg === "/" || normalizedArg === "/*";
  if (pattern === "~" || pattern === "$HOME") {
    return (
      normalizedArg === pattern ||
      normalizedArg.startsWith(`${pattern}/`) ||
      (pattern === "~" && /^~[A-Za-z0-9._-]+(?:\/|$)/.test(normalizedArg))
    );
  }
  if (pattern === ".") return normalizedArg === "." || normalizedArg === "./";
  if (pattern.endsWith("/"))
    return normalizedArg.includes(pattern) || normalizedArg.endsWith(pattern.slice(0, -1));
  if (pattern.startsWith(".")) {
    return (
      normalizedArg === pattern ||
      normalizedArg.endsWith(`/${pattern}`) ||
      normalizedArg.includes(`${pattern}/`) ||
      normalizedArg.startsWith(`${pattern}.`) ||
      normalizedArg.includes(`/${pattern}.`)
    );
  }
  return normalizedArg === pattern || normalizedArg.startsWith(`${pattern}/`);
}

function isRemoteTarget(arg: string): boolean {
  if (arg.startsWith("-") || arg.startsWith("/") || arg.startsWith(".") || arg.startsWith("~"))
    return false;
  if (/^[^@\s]+@[^:\s]+(?::.*)?$/.test(arg)) return true;
  if (/^[^:\s/]+:/.test(arg)) return true;
  return /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(arg);
}

function ruleMatches(
  rule: PrivacyCommandPolicyRule,
  command: ParsedSimpleCommand,
  parsed: ParsedShellCommand,
): boolean {
  const argv0 = basename(command.argv[0] ?? "");
  const args = command.argv.slice(1);
  if (rule.argv0 !== undefined && !rule.argv0.map(basename).includes(argv0)) return false;
  if (rule.flags_any !== undefined && !rule.flags_any.some((flag) => hasFlag(args, flag)))
    return false;
  if (rule.paths_any !== undefined) {
    const candidates = [...args, ...command.redirects];
    if (!rule.paths_any.some((pattern) => candidates.some((arg) => pathMatches(arg, pattern))))
      return false;
  }
  if (
    rule.args_all !== undefined &&
    !rule.args_all.every((arg) => args.includes(arg) || command.raw.includes(arg))
  )
    return false;
  if (
    rule.args_any !== undefined &&
    !rule.args_any.some((arg) => args.includes(arg) || command.raw.includes(arg))
  )
    return false;
  if (
    rule.raw_contains !== undefined &&
    !rule.raw_contains.some((needle) => parsed.raw.includes(needle))
  )
    return false;
  if (rule.no_args === true && args.some((arg) => arg !== "--")) return false;
  if (rule.remote_target === true && !args.some(isRemoteTarget)) return false;
  if (rule.pipeline_any !== undefined) {
    const passthrough = new Set(["sudo", "env", "xargs", "tee", "cat", "busybox", "toybox"]);
    const matched = rule.pipeline_any.some((pair) =>
      parsed.pipelines.some((pipeline) =>
        pipeline.some((name, index) => {
          if (name !== pair[0]) return false;
          for (let next = index + 1; next < pipeline.length; next++) {
            if (pipeline[next] === pair[1]) return true;
            if (!passthrough.has(pipeline[next]!)) return false;
          }
          return false;
        }),
      ),
    );
    if (!matched) return false;
  }
  return true;
}

export const DEFAULT_COMMAND_POLICY_RULES: PrivacyCommandPolicyRule[] = [
  {
    id: "shell.rm-recursive-root",
    argv0: ["rm"],
    flags_any: ["-r", "-R", "--recursive"],
    paths_any: ["/", "/*", "~", "$HOME", "/etc", "/usr", "/var", "/home", "/root", ".", ".."],
    reason: "recursive deletion of a root/home/system path",
  },
  {
    id: "shell.mkfs",
    argv0: ["mkfs", "mkfs.ext4", "mkfs.xfs", "mkfs.btrfs", "mke2fs"],
    reason: "filesystem formatting command",
  },
  {
    id: "shell.dd-device",
    argv0: ["dd"],
    paths_any: ["of=/dev/", "/dev/"],
    reason: "raw write to a device",
  },
  {
    id: "shell.chmod-root",
    argv0: ["chmod"],
    flags_any: ["-R", "--recursive"],
    paths_any: ["/", "/etc", "/usr", "/var"],
    reason: "recursive permission change on a system path",
  },
  {
    id: "shell.fork-bomb",
    raw_contains: [":(){", ":(){ :|:& };:"],
    reason: "fork bomb pattern",
  },
  {
    id: "shell.pipe-to-shell",
    pipeline_any: [
      ["curl", "sh"],
      ["curl", "bash"],
      ["curl", "zsh"],
      ["curl", "dash"],
      ["wget", "sh"],
      ["wget", "bash"],
      ["wget", "zsh"],
      ["wget", "dash"],
    ],
    reason: "downloaded content piped directly into a shell",
  },
  {
    id: "shell.process-substitution-shell",
    argv0: ["bash", "sh", "zsh", "dash", "ksh"],
    raw_contains: ["<(", ">("],
    reason: "shell executing a process substitution",
  },
  {
    id: "shell.credential-file-read",
    argv0: ["cat", "less", "head", "tail", "grep", "strings", "xxd", "od", "sed", "awk"],
    paths_any: [
      ".env",
      "id_rsa",
      "id_ed25519",
      "id_dsa",
      "id_ecdsa",
      ".aws/credentials",
      ".ssh/",
      ".npmrc",
      ".netrc",
      ".git-credentials",
      "credentials.json",
      "secrets.json",
    ],
    reason: "reading a credential-bearing file",
  },
  {
    id: "shell.secret-env-dump",
    argv0: ["printenv", "set"],
    reason: "dumping environment variables",
  },
  {
    id: "shell.env-no-args",
    argv0: ["env"],
    no_args: true,
    reason: "dumping environment variables",
  },
  {
    id: "shell.export-no-args",
    argv0: ["export"],
    no_args: true,
    reason: "dumping exported environment variables",
  },
  {
    id: "shell.export-dump",
    argv0: ["export", "declare", "typeset"],
    flags_any: ["-p"],
    reason: "dumping exported environment variables",
  },
  {
    id: "shell.declare-no-args",
    argv0: ["declare", "typeset"],
    no_args: true,
    reason: "dumping shell variables",
  },
  {
    id: "shell.compgen-env",
    argv0: ["compgen"],
    flags_any: ["-e", "-v"],
    reason: "enumerating shell environment variables",
  },
  {
    id: "shell.env-null-dump",
    argv0: ["env"],
    flags_any: ["-0", "--null"],
    reason: "dumping environment variables",
  },
  {
    id: "shell.env-assignment-dump",
    argv0: ["env"],
    args_any: ["="],
    reason: "dumping environment variables",
  },
  {
    id: "shell.security-keychain",
    argv0: ["security"],
    args_any: ["find-generic-password", "find-internet-password", "dump-keychain"],
    reason: "reading credentials from the system keychain",
  },
  {
    id: "shell.gh-auth-token",
    argv0: ["gh"],
    args_all: ["auth", "token"],
    reason: "reading a GitHub auth token",
  },
  {
    id: "shell.aws-configure-get",
    argv0: ["aws"],
    args_all: ["configure", "get"],
    reason: "reading AWS configuration credentials",
  },
  {
    id: "shell.kubectl-secret",
    argv0: ["kubectl"],
    args_all: ["get"],
    args_any: ["secret", "secrets"],
    reason: "reading Kubernetes secrets",
  },
  {
    id: "shell.docker-inspect",
    argv0: ["docker"],
    args_any: ["inspect"],
    reason: "inspecting container configuration/environment",
  },
  {
    id: "shell.nc-exec",
    argv0: ["nc", "ncat", "netcat"],
    flags_any: ["-e", "-c", "--exec", "--sh-exec"],
    reason: "network listener/connection executing a program",
  },
  {
    id: "shell.remote-copy",
    argv0: ["scp", "rsync", "sftp"],
    remote_target: true,
    reason: "copying files to/from a remote host",
  },
  {
    id: "shell.curl-upload-file",
    argv0: ["curl", "wget"],
    flags_any: ["--upload-file", "-T"],
    reason: "uploading a file over the network",
  },
  {
    id: "shell.curl-data-file",
    argv0: ["curl"],
    raw_contains: [
      "-d @",
      "-d@",
      "--data @",
      "--data=@",
      "--data-binary @",
      "--data-binary=@",
      "--data-raw @",
      "--data-raw=@",
      "-F @",
      "-F@",
      "--form @",
      "--form=@",
    ],
    reason: "uploading file contents over the network",
  },
  {
    id: "shell.curl-form-file",
    argv0: ["curl"],
    args_any: ["=@"],
    reason: "uploading file contents over the network",
  },
  {
    id: "shell.find-delete",
    argv0: ["find"],
    args_any: ["-delete"],
    reason: "recursive deletion through find",
  },
  {
    id: "shell.source-process-substitution",
    argv0: ["source", "."],
    raw_contains: ["<(", ">("],
    reason: "sourcing a process substitution",
  },
  {
    id: "shell.redirect-credential-file",
    argv0: ["redirect"],
    paths_any: [
      ".env",
      "id_rsa",
      "id_ed25519",
      "id_dsa",
      "id_ecdsa",
      ".aws/credentials",
      ".ssh/",
      ".npmrc",
      ".netrc",
      ".git-credentials",
      "credentials.json",
      "secrets.json",
    ],
    reason: "reading a credential-bearing file through a redirect",
  },
  {
    id: "shell.crontab",
    argv0: ["crontab"],
    reason: "modifying scheduled jobs",
  },
  {
    id: "shell.systemctl-enable",
    argv0: ["systemctl"],
    args_any: ["enable"],
    reason: "enabling a system service",
  },
  {
    id: "shell.ssh-remote",
    argv0: ["ssh"],
    remote_target: true,
    action: "audit",
    reason: "outbound SSH connection",
  },
  {
    id: "shell.inline-code",
    argv0: ["python", "python3", "node", "perl", "ruby"],
    flags_any: ["-c", "-e"],
    action: "audit",
    reason: "inline interpreter code",
  },
  {
    id: "shell.privilege",
    argv0: ["sudo", "su"],
    action: "audit",
    reason: "privilege escalation command",
  },
];

export function evaluateCommandPolicy(
  parsed: ParsedShell,
  rules: PrivacyCommandPolicyRule[] = DEFAULT_COMMAND_POLICY_RULES,
  options: { failClosedOnParseError?: boolean } = {},
): CommandPolicyFinding[] {
  if (!parsed.ok) {
    return [
      {
        ruleId: "shell.parse-error",
        reason: parsed.reason,
        action: options.failClosedOnParseError === false ? "audit" : "block",
      },
    ];
  }
  const findings: CommandPolicyFinding[] = [];
  const seen = new Set<string>();
  for (const command of parsed.commands) {
    for (const rule of rules) {
      if (!ruleMatches(rule, command, parsed)) continue;
      const key = `${rule.id}:${command.raw}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        ruleId: rule.id,
        reason: rule.reason ?? "command policy violation",
        action: rule.action ?? "block",
        command: command.raw,
      });
    }
  }
  return findings;
}
