# Changelog

## [3.0.2](https://github.com/r13v/form-please/compare/v3.0.1...v3.0.2) (2026-12-09)


### Bug Fixes

* keep a schema issue when setIssues runs before a render; add a stored issues oracle ([#69](https://github.com/r13v/form-please/issues/69)) ([56eedd0](https://github.com/r13v/form-please/commit/56eedd01fcb1b6cbb58abd022c144a1c0cbd4bd7))
* keep managed transaction previous values; add an array reconcile oracle ([#67](https://github.com/r13v/form-please/issues/67)) ([7d3af73](https://github.com/r13v/form-please/commit/7d3af73d30f6a4f251d47107a2c28a6b0301e74d))
* save the last observed input after the last usePersistence hook unmounts; add a usePersistence oracle ([#70](https://github.com/r13v/form-please/issues/70)) ([032c9f9](https://github.com/r13v/form-please/commit/032c9f931b9691139e3f92d41345940a3663bd5a))
* whenHidden, managed update, error focus, history, and persistence bugs found by property-based oracles ([#65](https://github.com/r13v/form-please/issues/65)) ([ddeb5f1](https://github.com/r13v/form-please/commit/ddeb5f18ff32c8ec69c2883776e5a32c966db43c))

## [3.0.1](https://github.com/r13v/form-please/compare/v3.0.0...v3.0.1) (2026-11-23)


### Bug Fixes

* do not render field options beside inputs that did not produce them ([#63](https://github.com/r13v/form-please/issues/63)) ([c875442](https://github.com/r13v/form-please/commit/c8754424c93743c9f7e2890c362169afdac12891))

## [3.0.0](https://github.com/r13v/form-please/compare/v2.1.0...v3.0.0) (2026-11-23)


### ⚠ BREAKING CHANGES

* see docs-site/src/pages/upgrade-to-v3.mdx for each entry.
    - defineForm and defineFragment accept only the builder callback; UiNode, FieldNode, SectionNode, ArrayNode and RenderNode are not exported.
    - FormKit, FormDefinition, FormFragment, CreateFormKitOptions and FormKitSlots take one kit type bag (FormKitTypes) instead of positional parameters.
    - kit.Submit has no binding prop; action selects the form.
    - form.update, api.update and reconcile return FormUpdateResult instead of the middleware return value.
    - The form binding does not change identity when options change; form.context gives the committed context.
    - SubmitSlotProps has no values and no type parameter.
    - Node IDs in nested arrays do not repeat the outer row prefix.
    - @hookform/devtools and @uiw/react-json-view are optional peer dependencies.
    - package.json declares no engines.

### Features

* managed custom fields, one form runtime, and a smaller public surface ([ac16d37](https://github.com/r13v/form-please/commit/ac16d37229d2e85de79bb7335989d523ca8726ec))


### Bug Fixes

* render kit.useFormContext callers again when form settings change ([b784b9a](https://github.com/r13v/form-please/commit/b784b9a4d520031cb1583406e5fa86f5d3716973))

## [2.1.0](https://github.com/r13v/form-please/compare/v2.0.0...v2.1.0) (2026-10-31)


### Features

* ship the documentation in the npm package for coding agents ([a09105d](https://github.com/r13v/form-please/commit/a09105dce4ca6c2a6124f06048fdfed83f8ac79c))

## [2.0.0](https://github.com/r13v/form-please/compare/v1.12.2...v2.0.0) (2026-10-29)


### ⚠ BREAKING CHANGES

* form.update, control updates, and generated array actions now throw when they change the number of rows of another mounted generated array. Use that array's actions or form.array(path).reconcile instead.
* an ArrayItem slot move to an index outside the array throws a RangeError instead of being ignored. The tester throws RangeError instead of TypeError for an invalid index, and tester.setValue on a field that the UI cannot edit returns an uncommitted transition.
* the devtools Features tab lists only configured features and shows "This form configures no optional features." when there are none.
* the Material UI preset i18n keys addItem, removeItem, moveItemUp, and moveItemDown are now arrayAdd, arrayRemove, arrayMoveUp, and arrayMoveDown. Item callbacks get { index, position } instead of a number.
* react-hook-form 7.81.0 or newer is required.

### Features

* guard generated array structure and add regression checks ([79b5882](https://github.com/r13v/form-please/commit/79b5882e57cb85c8178ecbe3943f1b5702bfa0a4))
* keep the form binding for an inline context with the same entries ([79b5882](https://github.com/r13v/form-please/commit/79b5882e57cb85c8178ecbe3943f1b5702bfa0a4))
* share array action messages across kits and export MUI parts ([79b5882](https://github.com/r13v/form-please/commit/79b5882e57cb85c8178ecbe3943f1b5702bfa0a4))


### Bug Fixes

* correct managed validation, row issues, and feature restores ([79b5882](https://github.com/r13v/form-please/commit/79b5882e57cb85c8178ecbe3943f1b5702bfa0a4))
* guard only row count changes of mounted generated arrays ([79b5882](https://github.com/r13v/form-please/commit/79b5882e57cb85c8178ecbe3943f1b5702bfa0a4))
* require React Hook Form 7.81.0 or newer ([79b5882](https://github.com/r13v/form-please/commit/79b5882e57cb85c8178ecbe3943f1b5702bfa0a4))
* support React Hook Form 7.90 and 7.91 ([79b5882](https://github.com/r13v/form-please/commit/79b5882e57cb85c8178ecbe3943f1b5702bfa0a4))


### Code Refactoring

* make node kinds, sources, restores, and features extensible ([79b5882](https://github.com/r13v/form-please/commit/79b5882e57cb85c8178ecbe3943f1b5702bfa0a4))
* share generated array actions between the runtime and the tester ([79b5882](https://github.com/r13v/form-please/commit/79b5882e57cb85c8178ecbe3943f1b5702bfa0a4))

## [1.12.2](https://github.com/r13v/form-please/compare/v1.12.1...v1.12.2) (2026-10-18)


### Bug Fixes

* keep React elements intact in readonly context ([#53](https://github.com/r13v/form-please/issues/53)) ([655bbd9](https://github.com/r13v/form-please/commit/655bbd9aa91b1e06827c8e097fb55059234036dc))

## [1.12.1](https://github.com/r13v/form-please/compare/v1.12.0...v1.12.1) (2026-10-14)


### Bug Fixes

* keep issues with their row on generated array move and remove ([#51](https://github.com/r13v/form-please/issues/51)) ([7506c9c](https://github.com/r13v/form-please/commit/7506c9c03740695df23936e7c4b241fcd8a13f24))

## [1.12.0](https://github.com/r13v/form-please/compare/v1.11.0...v1.12.0) (2026-10-12)


### Features

* accept forContext bindings in base kit Form, AutoForm, and Submit ([#49](https://github.com/r13v/form-please/issues/49)) ([87edf11](https://github.com/r13v/form-please/commit/87edf11b750bbd2d53fd57613652c1ead1b663dc)), closes [#48](https://github.com/r13v/form-please/issues/48)

## [1.11.0](https://github.com/r13v/form-please/compare/v1.10.0...v1.11.0) (2026-10-11)


### Features

* capture submit errors and allow kit.Submit outside Form ([#46](https://github.com/r13v/form-please/issues/46)) ([742319c](https://github.com/r13v/form-please/commit/742319ceaaf07ad3a0a3e1227270f8dd129a67ae)), closes [#42](https://github.com/r13v/form-please/issues/42) [#43](https://github.com/r13v/form-please/issues/43)

## [1.10.0](https://github.com/r13v/form-please/compare/v1.9.1...v1.10.0) (2026-10-08)


### Features

* add submit actions, external issues, and array reconcile ([#40](https://github.com/r13v/form-please/issues/40)) ([6a00f8e](https://github.com/r13v/form-please/commit/6a00f8ed423382e89ba60456ee35aba547317e4b))

## [1.9.1](https://github.com/r13v/form-please/compare/v1.9.0...v1.9.1) (2026-10-03)


### Bug Fixes

* make agent documentation access predictable ([#38](https://github.com/r13v/form-please/issues/38)) ([e0ce2b6](https://github.com/r13v/form-please/commit/e0ce2b614bb03e9ec720228e0a732ff729833b94))

## [1.9.0](https://github.com/r13v/form-please/compare/v1.8.0...v1.9.0) (2026-09-27)


### Features

* choose how many validation messages fields show with errorDisplay ([#35](https://github.com/r13v/form-please/issues/35)) ([c226106](https://github.com/r13v/form-please/commit/c226106e0d08f9ae6dea5ffca8c13724aa05b508))

## [1.8.0](https://github.com/r13v/form-please/compare/v1.7.1...v1.8.0) (2026-09-26)


### Features

* reset hidden field values with whenHidden ([#33](https://github.com/r13v/form-please/issues/33)) ([ed75375](https://github.com/r13v/form-please/commit/ed75375ede9567e52b12d1bc65b00f39a52770a6))

## [1.7.1](https://github.com/r13v/form-please/compare/v1.7.0...v1.7.1) (2026-09-26)


### Performance Improvements

* **types:** accept only helper-created nodes in builder lists ([#30](https://github.com/r13v/form-please/issues/30)) ([f22afb7](https://github.com/r13v/form-please/commit/f22afb721ed3873b5d27527f797f0a291e6fdd8e))

## [1.7.0](https://github.com/r13v/form-please/compare/v1.6.0...v1.7.0) (2026-09-26)


### Features

* add a native radio control and document form variants ([#28](https://github.com/r13v/form-please/issues/28)) ([7aa1a39](https://github.com/r13v/form-please/commit/7aa1a39cedec7d56a108a452b21e346d714d0713))

## [1.6.0](https://github.com/r13v/form-please/compare/v1.5.0...v1.6.0) (2026-08-18)


### Features

* improve devtools json render ([04aa6b0](https://github.com/r13v/form-please/commit/04aa6b0e7658ba0f6423bf90ac49625d6a02b713))

## [1.5.0](https://github.com/r13v/form-please/compare/v1.4.0...v1.5.0) (2026-08-17)


### Features

* add devtools ([49122e5](https://github.com/r13v/form-please/commit/49122e588461aecf4c5f7ae8378daa227824c1e1))
* add features hooks ([6f71e2d](https://github.com/r13v/form-please/commit/6f71e2d2228f17098c067e51a1b8331748afadcc))
* add workflow example ([807d284](https://github.com/r13v/form-please/commit/807d2845ebe582c40a61899f7bb0aeefcaf994cb))
* define form with middlewares ([747273e](https://github.com/r13v/form-please/commit/747273e4401ba4f7128dc3bd9642aa10f55a7b3e))
* enhance documentation for array handling and validation ([42e02ee](https://github.com/r13v/form-please/commit/42e02eecc9178523bfd43bad523be8d5cc236cb7))
* enhance submit slot with live state and typed values ([18802bd](https://github.com/r13v/form-please/commit/18802bda4486703786ec577adb0d8108b80bc8f7))
* improve form value handling and persistence ([cc97b5a](https://github.com/r13v/form-please/commit/cc97b5ab3111d0748386e2c9e83cfdb7e83b5eb3))
* introduce schema-bound UI builders for form definitions ([0ddd174](https://github.com/r13v/form-please/commit/0ddd174527eec827c23f4a0bb06e0475e518d822))
* load selectable options asynchronously ([0d8b851](https://github.com/r13v/form-please/commit/0d8b85190de30513b55fa00ef2695c80c8cdb54e))
* support form fragments ([55b8719](https://github.com/r13v/form-please/commit/55b871935753fdd3a2c2f39817e6c2841439a257))


### Bug Fixes

* address issues ([0f2c7dc](https://github.com/r13v/form-please/commit/0f2c7dc9480bec8f337e0ea347f9382ddddb359a))

## [1.4.0](https://github.com/r13v/form-please/compare/v1.3.0...v1.4.0) (2026-08-07)


### Features

* check schema enum-like options in definition ([3cc4389](https://github.com/r13v/form-please/commit/3cc43896618fd44f0e4a51c7988686cc361a7971))

## [1.3.0](https://github.com/r13v/form-please/compare/v1.2.0...v1.3.0) (2026-08-06)


### Features

* add middlewares support ([#12](https://github.com/r13v/form-please/issues/12)) ([8e4a30e](https://github.com/r13v/form-please/commit/8e4a30e1ecc03985c35db42a33c4a1b1d206cfd9))

## [1.2.0](https://github.com/r13v/form-please/compare/v1.1.0...v1.2.0) (2026-08-04)


### Features

* use RHF as runtime ([#10](https://github.com/r13v/form-please/issues/10)) ([d041c11](https://github.com/r13v/form-please/commit/d041c11c86b296e1634c23b36f3ec6a2aef785c7))

## [1.1.0](https://github.com/r13v/form-please/compare/v1.0.0...v1.1.0) (2026-08-03)


### Features

* use Tanstack Form runtime ([037ad1a](https://github.com/r13v/form-please/commit/037ad1acd5b970cbb7277d14e4052260ae9a86eb))

## 1.0.0 (2026-07-31)


### Features

* add `FormInstance` ([43c1445](https://github.com/r13v/form-please/commit/43c1445cc87c0e839992255130298a2fc1ffb8a1))
* add docs learning lab ([4ba882b](https://github.com/r13v/form-please/commit/4ba882b2f6b70736483032005d73a3ab3f086b30))
* add docs verification gates ([b4ef10c](https://github.com/r13v/form-please/commit/b4ef10c2fd7217e23187d5a3c57ba3990f2ce054))
* add native choice and file controls ([352ddad](https://github.com/r13v/form-please/commit/352ddadeb5fb7f1a4030d9ae147fd26160878b33))
* add packed consumer smoke fixtures ([f58f160](https://github.com/r13v/form-please/commit/f58f16027082616ce228c34931ad1a2ed80149ec))
* add release-equivalent ci ([dd62736](https://github.com/r13v/form-please/commit/dd627369dbb366c142f4dd92c14c2406ec737527))
* add structural layout css ([724c2cd](https://github.com/r13v/form-please/commit/724c2cd12673d19885eb7439ecb07d7bf8acfb14))
* add support for render nodes in UI definitions ([a065520](https://github.com/r13v/form-please/commit/a065520f85f25f54687a5f6f1ddbcdb258ae2390))
* allow React component as label/description ([2fb0671](https://github.com/r13v/form-please/commit/2fb067113dba89a92be1b8cfac1db9e34cbc1893))
* better ts ([7765989](https://github.com/r13v/form-please/commit/77659899438136ba20f3a4824a4685ec01db5805))
* build docs tutorial shell ([5958320](https://github.com/r13v/form-please/commit/59583209b5419c1c849c00ef1df40a60573facca))
* complete public documentation ([4f2a78a](https://github.com/r13v/form-please/commit/4f2a78a765ae84bd27e198a4c637d319a67e4dc6))
* complete release gate validation ([ddee8fa](https://github.com/r13v/form-please/commit/ddee8fa64a46be1dfc1ca663abcf8bd61fbc3d9e))
* configure trusted npm publication ([e90ebda](https://github.com/r13v/form-please/commit/e90ebdafe3b251e59be4c6506b9ba81d1a89c341))
* correct declaration routing foundations ([4b6b28b](https://github.com/r13v/form-please/commit/4b6b28be3d05cc479aa514051a7271391c8834c5))
* default createFormKit slots ([8c3d32a](https://github.com/r13v/form-please/commit/8c3d32a919167dc02a8f0e82719c11bab7b4f5ff))
* define default slot i18n contract ([6058803](https://github.com/r13v/form-please/commit/6058803ebafb71c14ecf5a412bc0017d9613ebef))
* define react-free form definitions ([e43ad31](https://github.com/r13v/form-please/commit/e43ad316a9740b09d509c8a418701e1c59a291f2))
* delete superseded docs guides ([3a9cd9b](https://github.com/r13v/form-please/commit/3a9cd9b106d7c27870f7fa0803fefd2374b226fd))
* deploy docs to GitHub Pages ([7ccbd2a](https://github.com/r13v/form-please/commit/7ccbd2a22878874197d019d42506dce37a689e2e))
* embed interactive lab in vocs ([03ab7fe](https://github.com/r13v/form-please/commit/03ab7fec48b005b0a82f26256e79c6ee29b5cf7f))
* establish docs package routing ([bf31f26](https://github.com/r13v/form-please/commit/bf31f26baa7f880eb8606494f984441ae7047434))
* export native defaults API ([f9b7d51](https://github.com/r13v/form-please/commit/f9b7d51fef017e609442831dbc90ca38f1619c61))
* extend native controls to include `time` and `select` with no selected option ([eedfcfa](https://github.com/r13v/form-please/commit/eedfcfa4e4c608d49349f866173d85769a2a9c75))
* finalize default slots docs plan ([b0a36e2](https://github.com/r13v/form-please/commit/b0a36e25e50e924c1179de39fd061a8043a945ac))
* get rid of `computed` ([714c630](https://github.com/r13v/form-please/commit/714c6304f2b86aea095b2804700046aeea17a2a8))
* implement accessible default slots ([5ba5641](https://github.com/r13v/form-please/commit/5ba56414195fd6b6ef6cb668f6953df6c021ca1f))
* implement array commands ([de71469](https://github.com/r13v/form-please/commit/de71469ad808444e19a6d23a2671b1c837833ece))
* implement atomic value transactions ([5775eb2](https://github.com/r13v/form-please/commit/5775eb248759d670a710b5fc7573c1f02ae17cde))
* implement classic react submission ([a3f3117](https://github.com/r13v/form-please/commit/a3f311799c8d25d6e52cd43c56877964ce3a5479))
* implement core validation lifecycle ([4c1ce27](https://github.com/r13v/form-please/commit/4c1ce274584d36f49dbec213bc6142df1e9b761b))
* implement form kit shell ([3958402](https://github.com/r13v/form-please/commit/3958402e87720f06ba8ca06063392817720faaff))
* implement form store foundation ([a6e80fd](https://github.com/r13v/form-please/commit/a6e80fd7177dbda57ae788f6f22f8dccabe9e230))
* implement hidden form data serialization ([ddf89ee](https://github.com/r13v/form-please/commit/ddf89ee59c5b3509c41d63ac802d5821a9c683f3))
* implement issue storage ([d90d757](https://github.com/r13v/form-please/commit/d90d757e21a310ff6cadbbf9fd9152488eb14b78))
* implement react 19 action adapter ([00c445e](https://github.com/r13v/form-please/commit/00c445e032feb2af586a904a69b90520af0a2832))
* implement react form hooks ([05f61d9](https://github.com/r13v/form-please/commit/05f61d96d50fbbd3e4dc518a3c5e078937011a6b))
* implement reset and value policies ([e682ed1](https://github.com/r13v/form-please/commit/e682ed1fddab9315ff410942994a0133a1d0a6d6))
* implement schema path foundation ([1a87fb0](https://github.com/r13v/form-please/commit/1a87fb062460c28cea84ed0909643494bfcaf1fc))
* implement server form data parser ([2b54977](https://github.com/r13v/form-please/commit/2b549775767da0137ec6afdcf39a309bd5e43661))
* implement text-like native controls ([1195717](https://github.com/r13v/form-please/commit/1195717846dbc54b33f8f18bd411d9dacc439354))
* implement value operations ([e7256b4](https://github.com/r13v/form-please/commit/e7256b43f828bd013e24c6799f79256bc6dcbd09))
* improve `computed` to tack deps automatically ([bdee05b](https://github.com/r13v/form-please/commit/bdee05b3326b43d55461b97890bb4e3c0acc4be4))
* improve `render` nodes and add `fragment` support ([1e0675b](https://github.com/r13v/form-please/commit/1e0675b1a9361a854b181bee32eb807243d0b080))
* improve default array field slot ([2a42755](https://github.com/r13v/form-please/commit/2a42755c0d60a07fb7482c7a51dee23a4bd6c4dc))
* integrate docs workflow verification ([9a11ca2](https://github.com/r13v/form-please/commit/9a11ca2ead679a16caaf9006a5ee8b9ef4a6b4a1))
* lock docs page map ([ac46948](https://github.com/r13v/form-please/commit/ac469485b79cb01a1be0c74eeaf532c395f62903))
* make docs examples executable ([18f16fd](https://github.com/r13v/form-please/commit/18f16fd2ff38f813ad9bf202e2cad1ef432c6790))
* migrate core vocs pages ([fc26a01](https://github.com/r13v/form-please/commit/fc26a01e0cf20f14063c6d0b3a4f435fc2917f16))
* migrate public English guides ([3795079](https://github.com/r13v/form-please/commit/3795079c3b499e0699116804e293fecaaf90c989))
* render generated arrays ([46e63d2](https://github.com/r13v/form-please/commit/46e63d2121ff8477e7de9f46d654aed7d0f0bdea))
* render generated fields and auto form ([8a5cf25](https://github.com/r13v/form-please/commit/8a5cf252a8cc4e8fe13a92e7306a4886146c4682))
* replace docs shell with Vocs ([54fa2b0](https://github.com/r13v/form-please/commit/54fa2b034c48bc858c89ac2f2a2ce58428f53def))
* resolve ui state ([6d806dd](https://github.com/r13v/form-please/commit/6d806dd20a1bff73bcae7c78172a91d4f3cf086f))
* support async resources ([d8f08e3](https://github.com/r13v/form-please/commit/d8f08e365ada8880751481cb07939a3ddeb0c2b7))
* update repository contracts for defaults ([381e23c](https://github.com/r13v/form-please/commit/381e23c77a987bd3d0ca5bedf40a00d32e83ecc4))
* verify acceptance criteria ([d145d85](https://github.com/r13v/form-please/commit/d145d8510b6d0175a27108f4ea09ec3eb67a8b5a))
* verify acceptance criteria ([537a373](https://github.com/r13v/form-please/commit/537a373e90dece0ac11374cb16b4165c1eb81a3e))
* verify packed package output ([9f3d8e4](https://github.com/r13v/form-please/commit/9f3d8e4272e25942e4d18241c553dea1dbd58ec0))


### Bug Fixes

* address code review findings ([86fcb77](https://github.com/r13v/form-please/commit/86fcb77641982f5b405d88168b85c02f35a89cc5))
* address code review findings ([b1f76be](https://github.com/r13v/form-please/commit/b1f76be094f195739bcf3d972dc3d5c550767e10))
* address issues ([466d1fd](https://github.com/r13v/form-please/commit/466d1fd6dd47b69824fff64d9f2a35ea2bacfd02))
* make CI verification clean-checkout safe ([aac909f](https://github.com/r13v/form-please/commit/aac909f0076cdbc59f36ff9292a52c66900d464b))
