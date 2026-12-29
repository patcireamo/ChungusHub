# Group chats: architecture & maintenance

A group chat puts several characters in one scene. One person writes with their persona,
every character sees the same active branch, and every assistant answer belongs to exactly
one figure permanently. Single-character chats keep their existing data, keyboard flows,
and prompt behaviour. Existing orphaned single chats remain single chats.

## Goals and invariants

- A group starts with at least two distinct characters. After creation the cast may shrink
  to one or zero members: the story stays readable and repairable, and model actions are
  blocked when no member can answer.
- Identity is the card id, not the display name. Same-named cards get unique stable group
  labels (`Alex`, `Alex (2)`). Reordering keeps labels; removing a card or deleting it from
  the library leaves historical text and labels readable.
- Every group member pins a character version through `chatVersionSeed`: the character's
  default version while it exists, else the first version ever made, else null for an
  unversioned character. The first fork pins previously unbound group memberships to the
  new `Original` baseline, together with unbound single chats.
- Removing a member from a group never deletes a library card. Deleting a card detaches
  its memberships from affected groups and bumps their revisions. Deleting a version is
  refused while any single chat or group membership is pinned to it.
- A group chat keeps `character_id`, `character_version_id`, and `seeded_greetings` empty.
  Persona, preset, connection, lorebooks, scene, and steering are chat-level state, stored
  in `feature_state` or their own tables as before. A new group starts empty from the
  chosen persona and app defaults; it does not inherit a member card's defaults and does
  not chain card greetings.
- Existing single-chat rows are not rewritten. Schema migration 46 is additive.

## Storage and server rules

Migration 46 adds:

- `chats.group_mode` (`'rotate'`, `'manual'`, or NULL) and `chats.group_rev`;
- `chat_group_members` with `chat_id`, `character_id`, `character_version_id`, `position`,
  `muted`, and `label`, unique per chat and character plus per chat and position, with an
  index on character id;
- `messages.speaker_character_id` and `messages.speaker_name`, null on single-chat and
  user/system rows.

`server/db.ts` enforces the rules instead of trusting callers:

- `insertGroupChat` creates a group and its ordered cast in one transaction, validates
  character type, distinct ids, labels, and version seeds.
- `updateChatGroup` takes an expected revision, checks mode, member objects, ownership of
  requested versions, unique labels, and order, then rewrites the cast and increments
  `group_rev`. A conflict is refused; the client reloads and retries.
- `appendGroupMessage` and `commitGeneratedTurn` require the expected active leaf (and
  group revision for groups), validate membership, and resolve the stored `speaker_name`
  server-side. They write the message and move the chat pointers in one transaction.
  `commitGeneratedTurn` also captures the valid label at request start so a reply survives
  a closed tab or a later card edit.
- Generic `insertMessage` validates group assistant speakers too, so no write path can
  bypass speaker attribution. `updateChat` rejects writing single-chat character columns
  onto a group.
- `duplicateChat` copies mode, cast, labels, order, versions, and all message speaker
  fields; the copy's revision starts at 0.
- `getChat`, `getAllChats`, and `getMessagesDelta` include the ordered cast; list views
  load memberships in one grouped pass. New methods are registered in `MUTATION_SCOPES`.
- Card deletion bumps affected groups' revisions. `localStorage`-style direct row edits
  are not a supported shortcut.

Speaker planning is pure in `src/lib/utils/group-plan.ts`:

- **Rotate** (default): the next non-muted member after the last speaker found on the
  active path, wrapping at the end. A previous speaker no longer in the cast restarts at
  the first available member. The active path, never a global counter, chooses the order,
  so swipes and loaded branches select the right figure.
- **Manual**: sending stores only the user turn; `Reply now` asks any member individually.
- **One-time choice**: `Next: Name` overrides the chat mode once. It belongs to the chat
  and active branch and disappears on chat switch, branch change, or clearing. An explicit
  choice may override mute once.
- **Round**: every non-muted member answers once in list order. The choice carries the
  planned model-call count; later figures are planned only after the previous answer lands.
- Muted members remain part of the cast and scene. If all are muted the composer offers
  send-only and reply-now.

## Generation and branches

A send computes the planned speaker ids before preparing the prompt. Prompt review and
`prepare` still run first. After approval the user turn is saved once with the expected
leaf and `group_rev` in one transaction; a conflict keeps the draft. In manual mode with no
speaker, no model call and no steering spend occurs.

For each planned figure:

1. The next prompt is rebuilt from the current branch (including the previous figure's
   just-stored answer), with that figure's selected speaker id.
2. Prompt review applies again per reply when enabled.
3. The stream carries `speakerCharacterId`, so name and portrait are fixed before the
   first token. The server pre-validates chat, parent, membership, version, group revision,
   and, for groups, a stale `expectedLeafId`.
4. The server commits the reply with the captured label and expected group revision in the
   same transaction as the chat pointer move.
5. The client reloads current data before planning the next figure. A changed leaf,
   different group revision, error, or stop ends the round. A lost connection never starts
   a second automatic call.

`Stop` ends the whole round, including between requests. A partial answer that already
streamed stays under its correct speaker; a stop before any token creates no row. Retry,
swipe, rewrite, and continue reuse the reply's original speaker and its current pinned
version. A different figure generated as an alternative is a sibling branch, not a
replacement of another figure's answer. Editing, branching, and duplicating preserve the
speaker fields.

## Prompt, macros, and context

The generation path lives in `src/lib/utils/prompt-builder.ts`; the pure assembler remains
in `src/lib/utils/prompt-assembly.ts`.

- **Group preset default**: a group chat with no live explicit preset claim resolves to the
  bundled `standard_chungus_group` profile, falling back to the app's active preset if that
  default is unavailable. The order is explicit chat claim, then group default, then app
  active. Unpinned existing groups resolve at read time with no row or settings rewrite.
  Single chats, fresh installs, and non-group contexts keep the app active preset and the
  original name order among presets; the automatic global fallback skips the group-only
  preset whenever any non-group preset exists, while a deliberate active selection including
  the group preset is respected. All preset consumers (setup, builder, controls, regex,
  memory, and meters) resolve through `utils/chat-setup.ts`; custom presets, drafts, and
  explicit group overrides still win.
- **One active card per reply**: `PromptBuildContext.speakerCharacterId` selects the group
  member. Its pinned version supplies the card sheet, linked lorebooks, and steering
  target. `resolvedCharacters` holds only that active card. A missing card or dangling
  version pin fails loudly with a `Manage group` hint; there is no silent fallback to
  another variant.
- **Shared group context and final rule**: `groupNames`, `speakerName`, and `groupTitle`
  add a short context block before the context budget is checked and before the history is
  injected. The block names the group, the ordered participants, and states the rule:
  reply only as the active speaker for exactly one turn; every other member (named by
  stable label, including muted ones) is separately controlled and is not a
  narrator-playable side character; never write their dialogue, actions, reactions,
  thoughts, feelings, or decisions or continue their turns or the user's; the active speaker
  may address or react to what happened, then stops with the answer open. The rule takes
  precedence over preset instructions to play the world or side characters. The same rule
  is reinforced immediately before generation after history and preset: as a trailing
  system message in normal modes, as the strict virtual user turn, or inside Continue and
  Rewrite final instructions without changing their anchors. Empty-preset fallback shares
  this assembly path; group openings use an opening-specific final reinforcement. The block
  and reinforcement are priced in the prompt breakdown and create no stored message.
- **`{{char}}` rules**: preset and card fields use the active speaker label. Earlier
  assistant history rows expand `{{char}}` to their own locked speaker name. User rows in a
  group expand `{{char}}` to the group title. `{{user}}` follows the chat persona. These
  rules are shared by history injection, `{{chatHistoryLastN}}`, last-turn macros,
  transcripts, search hits, and display helpers.
- **History attribution**: group history rows get a `Speaker: ` prefix before equal roles
  are merged by connection post-processing, so names survive role merging and budget
  trimming. Raw stored text is untouched; image attachments remain on their rows.
- **Continue and Rewrite**: both keep their own trailing instructions; Continue's
  `continuationSent` join anchor stays unprefixed while still expanding the correct speaker.
- **Lorebooks and steering**: global books, the active speaker card's pinned-version
  books, persona books, and chat-linked books resolve through the same lorebook resolver,
  with chat mutes last. Steering resolves global, chat, active character, and active
  version scopes; one-shot notes are spent only after the stored reply whose prompt carried
  them. The composer steering list shows one combined set: global, current chat, every
  member's character and bound-version notes (muted and disabled included), deduped and
  ordered, while the editor's Character pill opens a compact member menu that binds only
  that note without touching the speaker plan.
- **Live surfaces**: Prompt Builder, InputArea, token meters, prompt review, debug log, and
  live macro contexts use the same planned speaker. With Round, the title ring names the
  next call while the selector shows the total planned calls.

## Engines and side paths

- **Memory**: `speakerFor` attributes every row from its locked group label, speaker id,
  persona stamp, or single-chat fallback. Summaries are written against the whole cast:
  member cards come from each member's pinned version under their group labels, linked
  books and applicable steering are combined, and the extraction prompt names each row's
  speaker. Branch separation and coverage derivation are unchanged.
- **Sprites**: the desktop sprite follows the newest assistant reply's speaker. Only that
  speaker's turns supply resolved sprite labels, so one member's label never resolves
  against another member's sprite pack. The sprite prompt receives that speaker id, so
  `{{char}}` and the card fields name that member.
- **Composer transforms**: Spellcheck and Impersonate are group-aware. History rows keep
  their speaker labels and group-title self refs, while Impersonate selects no active
  speaker and injects no `Reply only as ...` group instruction; the reader is writing
  their own turn, not a cast reply.
- **Opening scene and manual insert**: a group opening scene selects an explicit speaker
  first; manual assistant insert asks which figure is credited and calls no model. Both
  store the chosen speaker attribution. The group opening direction is a distinct shipped
  default (`DEFAULT_GROUP_OPENING_SCENE_PROMPT`): it frames `{{idea}}` as a shared premise,
  asks for one opening beat anchored immediately in the selected label doing or seeing
  something, in their dialogue and POV only, keeps surroundings neutral, forbids staging or
  inventing other members or the user, and stops before they respond. The single-chat
  default (staging and NPC dialogue) is never used for groups, even when explicitly saved as
  an override; custom templates and macros stay untouched and settings are never rewritten.
  Single-chat openings keep the shipped default byte-for-byte. The late opening reinforcement
  is opening-specific and sits after preset and history, using the strict virtual user turn
  where needed, priced in the prompt breakdown and creating no stored row.
- **Side commands**: `/retry`, `/swipe`, `/continue`, `/say`, `/opening`, shortcuts, and
  message actions use the same speaker, branch, and revision rules as the buttons.
- **Stats and library counters**: group messages count once in overall effort/story/activity
  totals. Assistant effort belongs only to `speaker_character_id`, never to the whole cast.
  Membership-aware counters and version usage include group bindings.

## Surrounding interfaces

- **Library and chats**: group selection uses the existing library browser in multi-select
  mode; selection order survives filters. Groups appear with stacked avatars and `+N` in
  lists, previews, and search; each member's character filter finds the group once.
  A normal character click still opens that character's latest single chat.
- **Chat UI**: the setup chip shows reply mode and ordered members with portrait, name,
  version, mute, ordering, and removal controls. The speaker menu sets `Next`, `Round`, and
  `Reply now`. Speaker switches are announced once, not on every token. Narrow layouts
  shorten the selector before hiding its label while keeping round count and the composer
  reachable. The steering popover keeps the single common note list with stable member
  subtitles; its editor's grouped Character menu shows portraits and names only.
- **Revision conflicts**: concurrent edits of the cast or mode use optimistic concurrency
  through `group_rev`; a conflict reloads and lets the reader retry instead of overwriting.
- **Sync**: existing `chats` and `messages` broadcast scopes carry group changes; generated
  replies and speaker labels arrive through the normal refresh paths.

## Assistant and SillyTavern import

- **Assistant**: system prompt, data model, chat reads, and freshness checks no longer
  assume one character per chat. `read_chat_context` returns a group object with mode,
  revision, ordered members (label, mute, position, version pin, full card fields from the
  pinned version, or a deleted marker); `read_chat_messages` marks each group assistant row
  with its speaker id and label; `search_chats` and approval cards name the speaker;
  chat lorebooks include every member's pinned links. Message entries expose speaker fields
  read-only. `add_steering` with character or version scope requires an explicit
  `characterId` when a group has more than one member and refuses non-members. Version
  deletion counts both single-chat pins and group membership pins in `pinnedChatCount`.
- **SillyTavern single-character import**: `convertSillyTavernChat` detects recognized
  group transcripts, either from header group markers or from more than one distinct
  non-user, non-system speaker name, and refuses them instead of assigning the transcript
  to one card. `is_system` turns are ignored for speaker counting, including system
  messages with names other than `system`, so they cannot trigger a group false alarm.
  They still import as ordinary visible turns as before. Folder import and the single-chat
  picker report the refusal per file. This is a guard, not a SillyTavern group import.
- **Not here yet**: reading SillyTavern group definitions and JSONL group histories
  together, resolving unknown group figures during import, and assigning group labels or
  variants from a SillyTavern group definition. Explicit SillyTavern group import remains
  planned work; group creation and play in ChungusHub are independent of it.

## Backups, migration, and rollback

The 45 to 46 migration is additive and leaves old single chats readable. Current boot takes
a `preUpgrade` snapshot before opening and migrating a format-45 database, and the normal
backup store includes the database plus all content folders. The rollback path is:

1. Keep the migrated data folder and backups untouched.
2. Restore the `preUpgrade` snapshot into a separate data folder.
3. Start the old 1.1.1 build against that separate folder only.

Never start an old build against a migrated data folder: its newer-schema warning is a
guard, not a migration path. The rollback check is done only on isolated temp data: extract
`2014f40` with `git archive` and create legacy data with its 1.1.1 server, let the current
server take the format-45 `preUpgrade` snapshot and migrate to 46, then restore that
snapshot into a separate folder and open it with the old 1.1.1 server. The migrated live
folder is never opened by the old server, and the real user-data folder is never touched.

## Testing

Group behavior is pinned by focused tests rather than one broad smoke path:

- SQL/transactions and upgrade: `server/groupChat.test.ts`,
  `server/groupAppendParent.test.ts`, `server/schema-upgrade.test.ts`,
  `server/backup/upgrade-restore.test.ts`, `server/commitGeneratedTurn.test.ts`,
  `server/generationSurvival.test.ts`, `server/userStats.test.ts`.
- Pure planning/prompt/shape: `src/lib/utils/group-plan.test.ts`,
  `group-composer.test.ts`, `prompt-assembly.test.ts`, `prompt-builder.group.test.ts`,
  `macros.test.ts`, `composer-transforms.test.ts`, `sprites.test.ts`, `sprites`/engine
  service tests, `memory/group-context.test.ts`.
- Stores and UI flows: `src/lib/stores/group-chat-flow.test.ts`,
  `group-generation.test.ts`, `message-delete.test.ts`, `message-rewrite.test.ts`,
  message/setup/member component tests, and `sillyTavernChatImport.test.ts`.
- Assistant: `server/assistant/registry/group-chat.test.ts` plus the standalone registry
  smoke script.

The full gate remains `bun run check`, `bun test --timeout 30000` with the Windows regex
JIT workaround, and `bun run build`; isolated temp data only, never the real user folder.
