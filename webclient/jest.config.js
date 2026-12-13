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
  // es-cookie ships only as an ES module ("type": "module"), which jest cannot
  // load untransformed.
  transformIgnorePatterns: ['/node_modules/(?!es-cookie/)'],
};
