// ESLint flat config. Next 16 removed `next lint`, so `yarn lint` runs ESLint
// directly with the Next.js presets.
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals'
import nextTypescript from 'eslint-config-next/typescript'

const config = [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/generated/**',
      '.mercato/**',
      '.next/**',
      '.ai/**',
      '.claude/worktrees/**',
      'coverage/**',
      'storage/**',
      'data/**',
      'tmp/**',
      'next-env.d.ts',
    ],
  },
  ...nextCoreWebVitals,
  ...nextTypescript,
]

export default config
