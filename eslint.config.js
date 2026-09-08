const js = require('@eslint/js');

module.exports = [
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: { require: 'readonly', module: 'writable', process: 'readonly',
        console: 'readonly', __dirname: 'readonly', Buffer: 'readonly',
        setTimeout: 'readonly', setInterval: 'readonly', clearTimeout: 'readonly',
        fetch: 'readonly', URL: 'readonly', Response: 'readonly' }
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
      globals: { window: 'readonly', document: 'readonly', navigator: 'readonly',
        console: 'readonly', fetch: 'readonly', L: 'readonly', flatpickr: 'readonly',
        setTimeout: 'readonly', setInterval: 'readonly', clearTimeout: 'readonly',
        FormData: 'readonly', Response: 'readonly', caches: 'readonly', self: 'readonly',
        Blob: 'readonly', URL: 'readonly', localStorage: 'readonly',
        requestAnimationFrame: 'readonly', matchMedia: 'readonly',
        history: 'readonly', location: 'readonly', IntersectionObserver: 'readonly' }
    }
  },
  { ignores: ['node_modules/', 'public/**/*.min.js'] }
];
