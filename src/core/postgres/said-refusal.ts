// A refusal whose words can be said again in another language: a page opened
// with no chat around it speaks the browser's.
import { Refusal } from "./refusal";

export class SaidRefusal extends Refusal {
  readonly say: () => string;
  constructor(say: () => string) {
    super(say());
    this.say = say;
  }
}
