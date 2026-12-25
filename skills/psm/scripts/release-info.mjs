import { VERSION } from './version.mjs';

/**
 * PSM 发行信息（源码维护版，手工维护）。
 *
 * runtimeVersion：当前官方运行时版本号；改动发行内容即应提升版本。
 *   跟随产品版本（SKILL.md 的 metadata.version，经 version.mjs 读取），不单独手写。
 * knownRuntimeHashes：已发布的官方运行时产物哈希。用于识别「官方旧版」，
 *   使 runtime update 只升级可识别的旧产物，绝不覆盖本地修改。
 *   本列表只记录**已发布**版本的哈希，因此改动它必须伴随版本提升。
 * knownViewerHashes：旧独立查看器（view-memoery.js）的官方产物哈希。
 *   旧查看器保留但不再部署，viewer status 只用它判断既有文件是否为官方版本。
 *
 * 哈希用于识别已知产物字节，不是可独立认证来源的签名机制。
 *
 * 工单 10（暂存退役）源码与产物已重建，但本工单不发布：runtime/viewer 的新
 * 产物哈希暂不进已知列表（补录随发布动作进行，先例见工单 08 a20309a）；
 * 已知列表与 runtimeVersion 保持不变，官方历史哈希零删除。
 */
export const runtimeVersion = VERSION;

export const knownRuntimeHashes = [
  // 工单 13 之前的官方产物（v1.0.0，基线 1686aba）：保留为「官方旧版」，
  // 供 runtime update 升级识别与回退工具识别；哈希按发布形态（LF 归一）计算。
  '402db2f5f3cb5dd05188842991108c432ba80d01ba328972f91280497661ce36',
];

export const knownViewerHashes = [
  '0ecad1b05ee551947cb909bd37c2483857c639e0c464be298992755c3047816c',
  '92926da30ab989988db85f33ec1d3a985989303fff664fe0097e8afe17b14ac4',
  '6bbf63e788262f8815caa0665afb8ba089edf50986dccd49c58983e4fd228353',
  'e73c089a2fe16d938ae977ab305b41a0d9713a00fbe6ba0c79fe3c3af3fe5485',
  'bf9cfb7b9599cee24ed506ae47f69d955e6d7e3e45425db4dac3eb20ab2938b7',
  '40589187a693e4d2a4328bc563887ebf51df6797e6ff09c1041fbd8f57cacadc',
  'f11f86a6c3a7af76747adb53f75fb4dd84a1acc96dce01f51e6008f4a1f5bc37',
  '79f9a7ab5fe8b7b56258b04a01542a3a91dcaa53ac3e14b6fdf985b6cb065ab8',
  '16d6d8f05783d156fdbca5a38033bd3756aa61c581a1d96788de5a8cbeff08c2',
  '4303683b6d96a35b8c4b76958a3eebf30d76166be63619c97c06f0824e7a0e16',
  '7ad7d0dcdbfc01b7a82b24f7508a7ebb5ebb07ed9052eaae41c06061db9712f7',
  'f95284a950a7cec1b35f1e847bf94ec88fff509f27805c41eda55ff6a59704c3',
  '37394fac5db93becbb3b2b221dcfd260e794c971f372a2b31f4281e8a512207b',
  '6152aa7efe83efe12cff86168e19652d144964767aa2305f3f44faf1b9fcff35',
  'f785748a59931a0edf1b3b80050e0267c28ea92aab08432f83e08aa9ab218d27',
  '92c487d98b8618395c489a3ed26a2236d59f7cea3893251efbb22601ceaa54ba',
  '67ee78bf9f79f7c7fcf22051822e53201bac603d20ad360ae5d2334c43f7434f',
  '9798a7b7c324fa2dde7b03d283075eae51590f9f3627e8b42652d8602b54947c',
  '4baca30ab4532dc9da74480b1d6316055524a5a385af51904330d4e378a87902',
  '88137cb4b053f329d3234b47c9f4ccc12717fd089995d06bdc292f37d9c4ef8f',
  '9c6bec1f3d67bd7a699f77e92cab76e4fbdad648c9dca62b7d3eb91c381c92f9',
  '286679e52510622dbf5e9a363f32b233145a3b0b3016de4cc5d75a255c9e6b4e',
  'd193207e49ef04e700ebaa368f10d0cd2d076867c5a0b052c132e436730f05cc',
  '436cc1c497ff8ec90c8139a0355d884fa27d53952a45885e16571d3048bd49d4',
  'e9379af28d5aabb9061b263e6ff760fd109c1334a6305605202535d05757c267',
  '2f293ef7748e3d0eecc743622181345f8a264c5ebc3792bda4db929d33ef1e87',
  'c4f9467beb7dae37dff55a7f8eb70e2acb94019e6f8c2a1a6782b46caf8ff10e',
  '4fcfc56f9ef032f12c59b6c198ac5add31de69372c77cdb1d2f20cd80c5a7658',
  'cdc43635bbaa01149747f145a0debdf6f0d6e58c3031d07ce6efa8d868a1b7df',
  '0201445aa16e4267179695d28e41467c99eeeb7b5e4ace4740c8c2f9848dcadf',
  '9e2cf0e401e3cfd0c5b9ca445bb3af01d2db6465c7b1ce15380b97c9479a9780',
  // 工单 08 并入集成树后从合并源码重建的 viewer 产物（appendEventLockedHeld
  // 内嵌 evidence-ledger；LF 归一哈希）；既有官方哈希零删除。
  'c22d59bb6d3d6e9f5567368f2e0ae295b0ac94c80d477bec0daa90ba19e16537',
  '11387c49bc22408c363ee8286957d9163d8947713fc8bdb6ca269ca06301ba5a',
];
