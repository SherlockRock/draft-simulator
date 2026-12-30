import { Component, Show } from "solid-js";
import { Title, Meta } from "@solidjs/meta";
import { useNavigatorContext } from "../contexts/NavigatorContext";
import NavigatorSetup from "../components/navigator/NavigatorSetup";
import NavigatorDrafting from "../components/navigator/NavigatorDrafting";

// NavigatorWorkflow joins the route's session itself (its auto-join effect).
const NavigatorSessionView: Component = () => {
    const { navigatorContext, joinError, retryJoin } = useNavigatorContext();

    return (
        <div class="flex flex-1 flex-col overflow-hidden">
            <Title>Navigator Session - First Pick</Title>
            <Meta
                name="description"
                content="Configure and run live navigator draft analysis sessions."
            />
            <Show
                when={navigatorContext().session}
                fallback={
                    <Show
                        when={navigatorContext().error}
                        fallback={
                            <div class="flex flex-1 items-center justify-center text-slate-400">
                                Loading session...
                            </div>
                        }
                    >
                        {(error) => (
                            <div class="flex flex-1 flex-col items-center justify-center gap-3 text-red-400">
                                <span>Could not open this session: {error()}</span>
                                <Show when={joinError()?.retryable}>
                                    <button
                                        type="button"
                                        class="rounded-md border border-slate-600 px-3 py-1 text-sm text-slate-200 hover:bg-slate-700"
                                        onClick={() => retryJoin()}
                                    >
                                        Retry
                                    </button>
                                </Show>
                            </div>
                        )}
                    </Show>
                }
            >
                <Show
                    when={navigatorContext().session?.status === "setup"}
                    fallback={<NavigatorDrafting />}
                >
                    <NavigatorSetup />
                </Show>
            </Show>
        </div>
    );
};

export default NavigatorSessionView;
