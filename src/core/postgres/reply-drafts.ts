// The words of an answer while it is written, for whoever asked alone (docs/postgres-agents.md). In memory with the
// call in progress, never in the database: what isn't published is gone with it.

export interface DraftOptions {
  // How long words wait before they show, together with those that came meanwhile.
  every: number;
  limit: number;
  // Whether the person may still have the answer, asked before each time words show.
  stands: () => Promise<boolean>;
  // They may not: nothing more shows.
  lost: () => void;
  shown: (text: string) => void;
}

export interface Draft {
  // The whole text so far.
  wrote: (text: string) => void;
  // Nothing more shows. True when something had shown.
  close: () => boolean;
}

export class ReplyDrafts {
  private readonly texts = new Map<string, string>();
  private readonly writing = new Map<string, Draft>();

  get(replyId: string): string | undefined {
    return this.texts.get(replyId);
  }

  // Its call is over, however it ended.
  end(replyId: string): void {
    this.writing.get(replyId)?.close();
  }

  open(replyId: string, o: DraftOptions): Draft {
    let latest = "";
    let closed = false;
    let waiting = false;
    let timer: NodeJS.Timeout | undefined;
    const close = (): boolean => {
      closed = true;
      clearTimeout(timer);
      this.writing.delete(replyId);
      return this.texts.delete(replyId);
    };
    const show = async (): Promise<void> => {
      const text = latest;
      let stands: boolean | undefined;
      try {
        stands = await o.stands();
      } catch {
        // Nothing tells whether it may: it doesn't show, and is asked again.
      }
      waiting = false;
      if (closed) {
        return;
      }
      if (stands === false) {
        close();
        o.lost();
        return;
      }
      if (stands === true) {
        this.texts.set(replyId, text);
        o.shown(text);
      }
      later();
    };
    const later = (): void => {
      if (closed || waiting || latest === (this.texts.get(replyId) ?? "")) {
        return;
      }
      waiting = true;
      timer = setTimeout(() => {
        void show();
      }, o.every);
    };
    const draft: Draft = {
      close,
      wrote: (text) => {
        latest = text.trimStart().slice(0, o.limit);
        later();
      },
    };
    this.writing.set(replyId, draft);
    return draft;
  }
}
