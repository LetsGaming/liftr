// @vitest-environment jsdom
import { flushPromises } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import RankFlipCard from "~client/components/rank/RankFlipCard.vue";
import { mountWithProviders } from "../../helpers/mountWithProviders";

const mountCard = (props: { flipped: boolean; backActivated: boolean }) =>
  mountWithProviders(RankFlipCard, { props: { name: "Bank", tier: null, ...props }, attachTo: document.body });

describe("RankFlipCard", () => {
  it("the hidden card face is inert", async () => {
    const wrapper = mountCard({ flipped: false, backActivated: true });
    const face = (side: string) => wrapper.find(`.flip-face-${side}`).element;

    expect(face("front").hasAttribute("inert")).toBe(false);
    expect(face("back").hasAttribute("inert")).toBe(true);

    await wrapper.setProps({ flipped: true });
    expect(face("front").hasAttribute("inert")).toBe(true);
    expect(face("back").hasAttribute("inert")).toBe(false);
    wrapper.unmount();
  });

  it("moves keyboard focus to the face that becomes visible", async () => {
    const wrapper = mountCard({ flipped: false, backActivated: false });
    const front = wrapper.find<HTMLElement>(".flip-face-front").element;
    front.focus();

    await wrapper.setProps({ flipped: true, backActivated: true });
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.find(".flip-face-overlay").element);

    await wrapper.setProps({ flipped: false });
    await flushPromises();
    expect(document.activeElement).toBe(front);
    wrapper.unmount();
  });
});
