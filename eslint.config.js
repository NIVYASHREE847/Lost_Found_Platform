const js = require('@eslint/js');

module.exports = [
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'writable',
        process: 'readonly',
        console: 'readonly',
        __dirname: 'readonly',
        Buffer: 'readonly',
        setTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        structuredClone: 'readonly',
        clearTimeout: 'readonly',
        fetch: 'readonly',
        URL: 'readonly',
        Response: 'readonly'
      }
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|^next$' }],
      eqeqeq: ['error', 'smart'],
      'no-var': 'error',
      'prefer-const': 'warn'
    }
  },
  {
    files: ['public/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: {
        window: 'readonly',
        document: 'readonly',
        navigator: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        L: 'readonly',
        flatpickr: 'readonly',
        setTimeout: 'readonly',
        setInterval: 'readonly',
        clearTimeout: 'readonly',
        FormData: 'readonly',
        File: 'readonly',
        DataTransfer: 'readonly',
        createImageBitmap: 'readonly',
        AbortSignal: 'readonly',
        crypto: 'readonly',
        Response: 'readonly',
        caches: 'readonly',
        self: 'readonly',
        Blob: 'readonly',
        URL: 'readonly',
        localStorage: 'readonly',
        requestAnimationFrame: 'readonly',
        matchMedia: 'readonly',
        history: 'readonly',
        location: 'readonly',
        IntersectionObserver: 'readonly',
        MutationObserver: 'readonly',
        ResizeObserver: 'readonly',
        getComputedStyle: 'readonly',
        Promise: 'readonly',
        Map: 'readonly',
        Set: 'readonly',
        google: 'readonly'
      }
    }
  },
  // public/vendor holds third-party builds copied in verbatim from npm. They
  // are not ours to restyle, and linting a minified bundle produces hundreds
  // of findings that bury the real ones.
  { ignores: ['node_modules/', 'public/vendor/', 'public/**/*.min.js'] }
];
