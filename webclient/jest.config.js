/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  transform: {
    '^.+\\.tsx?$': 'ts-jest',
    // For the ESM-only packages let through by transformIgnorePatterns below.
    '^.+\\.js$': ['babel-jest', {
      presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
    }],
  },
  // These ship only as ES modules ("type": "module"), which jest cannot load
  // untransformed. filter-obj and split-on-first are query-string's deps.
  transformIgnorePatterns: [
    '/node_modules/(?!(es-cookie|query-string|filter-obj|split-on-first)/)',
  ],
};
