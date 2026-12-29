/**
 * One shared "who speaks?" request for actions that need an explicit group member:
 * opening scene, manual assistant insert, and Generate on a user turn without a planned
 * speaker. A dialog (or a test) attaches as the host, renders `pending`, then calls
 * `resolve(characterId)` or `cancel()`. With no host attached the request resolves to
 * null at once, so a headless caller never hangs and can refuse loudly instead.
 */
import type { GroupMember } from '$lib/types/chat';

export type GroupSpeakerPurpose = 'opening' | 'manual' | 'generate';

export interface GroupSpeakerRequest {
	id: string;
	chatId: string;
	purpose: GroupSpeakerPurpose;
	members: GroupMember[];
}

export interface GroupReaddRequest {
	id: string;
	chatId: string;
	characterId: string;
	label: string;
}

class GroupSpeakerPickerStore {
	pending = $state<GroupSpeakerRequest | null>(null);
	readdPending = $state<GroupReaddRequest | null>(null);
	private hosts = 0;
	private settle: ((characterId: string | null) => void) | null = null;
	private settleReadd: ((confirmed: boolean) => void) | null = null;

	/** Announce a mounted surface that will render `pending`. Returns its cleanup. */
	attachHost(): () => void {
		this.hosts += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.hosts = Math.max(0, this.hosts - 1);
			if (this.hosts === 0) {
				if (this.pending) this.resolve(null);
				if (this.readdPending) this.resolveReadd(false);
			}
		};
	}

	get hasHost(): boolean {
		return this.hosts > 0;
	}

	/** Ask consent before putting a missing original speaker back into a group cast. */
	requestReadd(options: { chatId: string; characterId: string; label: string }): Promise<boolean> {
		if (!this.hasHost || this.readdPending || this.pending) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			this.settleReadd = resolve;
			this.readdPending = {
				id: crypto.randomUUID(),
				chatId: options.chatId,
				characterId: options.characterId,
				label: options.label
			};
		});
	}

	resolveReadd(confirmed: boolean): void {
		const settle = this.settleReadd;
		this.settleReadd = null;
		this.readdPending = null;
		settle?.(confirmed);
	}

	request(options: {
		chatId: string;
		purpose: GroupSpeakerPurpose;
		members: GroupMember[];
	}): Promise<string | null> {
		if (!this.hasHost || this.pending || this.readdPending) return Promise.resolve(null);
		return new Promise<string | null>((resolve) => {
			this.settle = resolve;
			this.pending = {
				id: crypto.randomUUID(),
				chatId: options.chatId,
				purpose: options.purpose,
				members: options.members.map((member) => ({ ...member }))
			};
		});
	}

	resolve(characterId: string | null): void {
		const settle = this.settle;
		this.settle = null;
		this.pending = null;
		settle?.(characterId);
	}

	cancel(): void {
		this.resolve(null);
	}
}

export const groupSpeakerPicker = new GroupSpeakerPickerStore();
