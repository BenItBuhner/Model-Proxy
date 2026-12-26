import js from "@eslint/js";
import next from "@next/eslint-plugin-next";
import prettier from "eslint-config-prettier";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const ignores = {
  ignores: [
    "**/node_modules/**",
    "**/.next/**",
    "**/out/**",
    "**/dist/**",
    "**/build/**",
    "**/coverage/**",
    "**/data/**",
    "**/.storage/**",
    "**/test-results/**",
    "**/playwright-report/**",
    "**/*.bak*",
    "**/bun.lock",
    // Legacy Prism browser sidecar: its own package and lockfile, much of it is
    // page-injected script. Kept as shipped; not part of the workspace gate.
    "prism-agent/**",
    "**/next-env.d.ts",
    "deploy/bluegreen-state.env*",
    "deploy/caddy/upstreams/active.caddy",
    // Written by `convex dev`; the control-plane functions don't import it.
    "**/convex/_generated/**",
  ],
};

const typescript = {
  files: ["**/*.{ts,tsx}"],
  languageOptions: {
    parserOptions: {
      ecmaFeatures: { jsx: true },
    },
  },
  rules: {
    "no-undef": "off",
    "@typescript-eslint/no-explicit-any": "warn",
    "@typescript-eslint/no-unused-vars": [
      "error",
      {
        argsIgnorePattern: "^_",
        caughtErrors: "none",
        varsIgnorePattern: "^_",
      },
    ],
  },
};

// Next's build-time detection calculates ESLint config for the config/package
// file itself rather than a TSX source file. Register the plugin globally, but
// keep all Next rules scoped to the web app below.
const nextPlugin = { plugins: { "@next/next": next } };

const web = {
  files: ["apps/web/**/*.{ts,tsx}"],
  plugins: {
    "jsx-a11y": jsxA11y,
    "react-hooks": reactHooks,
  },
  languageOptions: {
    globals: { ...globals.browser, ...globals.node },
  },
  rules: {
    ...next.configs.recommended.rules,
    ...next.configs["core-web-vitals"].rules,
    "@next/next/no-html-link-for-pages": "off",
    ...jsxA11y.flatConfigs.recommended.rules,
    "react-hooks/rules-of-hooks": "error",
    "react-hooks/exhaustive-deps": "warn",
  },
};

const javascript = {
  files: ["**/*.{js,cjs}"],
  languageOptions: {
    globals: { ...globals.node, ...globals.browser },
  },
};

const commonJs = {
  files: ["**/*.cjs"],
  rules: {
    "@typescript-eslint/no-require-imports": "off",
  },
};

export default [
  ignores,
  js.configs.recommended,
  ...tseslint.configs.recommended,
  javascript,
  commonJs,
  typescript,
  nextPlugin,
  web,
  prettier,
];
