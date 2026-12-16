import { type FormAnswer, type OptionNote } from "../html-form/data";

/** Answers and their notes (on options and cards) displayed for an ask tool result. */
export interface AskToolDetails {
	/** Each named field's question and answer text, in form order (from `formAnswers`). */
	answers?: FormAnswer[];
	/** Notes attached to options (chosen or not) and cards; separate from the answer data. */
	notes?: OptionNote[];
	/** The deadline submitted the form's current values instead of the user. */
	timedOut?: boolean;
	/** Pending non-interactive HTML ask state awaiting user response. */
	pending?: {
		id: string;
		sessionId?: string;
		html: string;
		questions: {
			id: string;
			question: string;
			options: { label: string }[];
			multi?: boolean;
			recommended?: number;
		}[];
	};
	workingDefaults?: { id: string; option: string }[];
	critical?: { kind: "irreversible" | "public" | "hands" | "credential"; reason: string };
}
