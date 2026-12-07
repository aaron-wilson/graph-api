// infra/toolchain.mjs links infra/node_modules to the hub's pinned CDK toolchain first.
export default {
  envDir: false,
  test: { include: ["infra/**/*.test.ts"] },
};
