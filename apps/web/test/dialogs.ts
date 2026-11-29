import { beforeAll } from "vitest";

/** jsdom has no modal dialogs: they open and close as a browser's would. */
export function useModalDialogs() {
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function close() {
      this.open = false;
    };
  });
}
