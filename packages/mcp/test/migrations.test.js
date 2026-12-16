/**
 * Schema changes are new entries in the migrations list, never edits to applied ones
 * (CLAUDE.md, docs/development.md). This pins the digest of every migration that has
 * shipped: changing one of them fails here, adding version N+1 only requires appending
 * its digest below (print it with `node -e 'import("@duskfleet/core").then(c => console.log(c.migrationDigests()))'`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { migrationDigests } from "@duskfleet/core";

const SHIPPED = [
  { version: 1, sha256: "fa4707e3426fb48a34fca28313df083b19ee87ea45efd2ffefa7cd2cb3248ee8" },
  { version: 2, sha256: "406502037c695d770926f19c249847373402adb4f87a10cf6e7fd42b6ddafb94" },
  { version: 3, sha256: "4ab1916ce01188d8eda5c327bbfb992adbb97f6d41755f68785c9a6a5d115b93" },
  { version: 4, sha256: "9b71614f0ef3413508a0204aea15fb54f8974f9529e3b9a1eda9d5c806d0782e" },
  { version: 5, sha256: "362303ef1453593bf24b736a2e52626d78696bd7ccbd9a5b80db15b91070dd52" },
  { version: 6, sha256: "96492ffe77e5fa2bd9b256d317fd4f11a6a3b56fe82978680fadce44649f3734" },
  { version: 7, sha256: "6cc9b8cb42b8b4b581eacdb51a6748444f40c179dc3cf4b6c8eb89a2ce923e98" },
  { version: 8, sha256: "46ba5171a209ea14130a172a505b7188af26f95e024a107764aa0c1240bd96af" },
  { version: 9, sha256: "ca678b0e4e98c1baefd986778b329fa8f870650f8441d3ec39abbac6702a6f85" },
  { version: 10, sha256: "2e76d46da90a55c06ca8e6298f95e54fb94de3d479ac13973dc8543a0d348112" },
  { version: 11, sha256: "af336cc559b3e0663276d53ccd3e292f4ae8e402031fe13f23a4ad45158de448" },
  { version: 12, sha256: "c294406e3c2a07d81709a588bf76cf4f956ce9263d4edd550bddac74d8029ad9" },
  { version: 13, sha256: "92773f05128dd2ff416b962b67b4e33ec585422b7d804611c5de8219e45075e5" },
  { version: 14, sha256: "ccbcf51e17e27bd962e1d488a3c43649e6a594283cf428f8cbe3f9f7291985d4" },
  { version: 15, sha256: "b9a15fcd5ece973003cdec2c1a1e3a6e9052f0967a24b81e2b84811269099452" },
  { version: 16, sha256: "bde316636bbbc0a097aa8d9921df4c5f983ff70ee45112bf9511f49a7a4cc1c6" },
  { version: 17, sha256: "79a2323b8639caebb19f9aa4208cd29fdf1ed04439ebf11d73a832b3a10ffe03" },
  { version: 18, sha256: "2fc1eb7e77a4ebb1a88a058224da762ab54f6b383a70d3a87b940462108018c0" },
  { version: 19, sha256: "725011afa3141e0d80a266b7770d0cee55eed2ab89137aadef957826a3573767" },
  { version: 20, sha256: "61b3fb50d80ed13caa40bed44a70030972cad483b19d3b8cc07b30983a579cc3" },
  { version: 21, sha256: "d96b7f8d662372dd7a4b19a6b768b4a5d7b97763c83f4de0dff434a7ed284223" },
  { version: 22, sha256: "58d82cb57cf6b37e75cec820d596438768101c9c17001e056bdfe3645a14c926" },
  { version: 23, sha256: "16ea5d963ae8ec116723d26ed0e5a5ceda09a440e71049896063d3341104696a" },
  { version: 24, sha256: "fb2be24ba656ecefe3b9f93b781cea9cc704badc16443bfe6fcd5060231d167c" },
  { version: 25, sha256: "44f07d327e0653bdb4403dfee7acb00ca97eabbbbd6a831bfa34ce51969399f2" },
  { version: 26, sha256: "7ca1861d08578b17cb5c8a223637112637a832512b77597f7f4ea1972e0fa524" },
  { version: 27, sha256: "e565469d8ad0d6fc42388811272a2876caee963cc7fcb55cc3944036a6b4d3a0" },
  { version: 28, sha256: "8103cf1bb55a563d04a9df15ef0a6204d379c6c51d6b132bab3718a684b2ad55" },
  { version: 29, sha256: "8661aa0e342835a7e23e0b5ee2f1ac8119d5b9fd2b9e28a15f9278c085d36fb9" },
  { version: 30, sha256: "c8dce0cbc8ca1635e5abcff534917b77b4d822d5671ae2693d41dc1efcfe3c13" },
  { version: 31, sha256: "f3c343e42fe994caf95119c4d6219fc43b7779e85c3bc70f153398c325d95e8d" },
  { version: 32, sha256: "501c69c3e65d7cc19ee1ae81a84d85e60a833e34c96e3fab4a4bcc90dfd05757" },
  { version: 33, sha256: "32fe0f3939d8c2ead7660b5e8980b539d6ea94156c9530dcf820b24c054b7e92" },
  { version: 34, sha256: "405fb921605085639047d4819faaef1040549bbd908c9d4764538e160b7d96a0" },
  { version: 35, sha256: "c7572350d866563701923e01eb964a6263fa36585445300d2965be4df098e587" },
  { version: 36, sha256: "a2c963c1f8c023751a620f329a0da4ab1286bea10ec4e0ff5df16cddf41c1c6a" },
  { version: 37, sha256: "e34ecf45691442dd45640c9ea2be3c224237cb0fd80c95485c65b1efe534c1a0" },
];

test("shipped migrations are never edited, only appended to", () => {
  const current = migrationDigests();
  assert.ok(current.length >= SHIPPED.length, "a shipped migration was removed");
  for (const [i, shipped] of SHIPPED.entries()) {
    const m = current[i];
    assert.equal(m.version, shipped.version, `migration at position ${i} changed version`);
    assert.equal(
      m.sha256,
      shipped.sha256,
      `migration ${shipped.version} was edited: existing databases already applied the old SQL; add a new migration instead`,
    );
  }
  for (const m of current.slice(SHIPPED.length)) {
    assert.fail(
      `migration ${m.version} is not pinned in test/migrations.test.js: append { version: ${m.version}, sha256: "${m.sha256}" } once it is final`,
    );
  }
});

test("migration versions are consecutive from 1", () => {
  const versions = migrationDigests().map((m) => m.version);
  assert.deepEqual(
    versions,
    versions.map((_, i) => i + 1),
  );
});
