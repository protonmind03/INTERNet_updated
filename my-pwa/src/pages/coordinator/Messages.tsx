import MessageFab from "../../components/MessageFab";
import MessagesList from "../../components/MessagesList";
import CoordinatorLayout from "../../layouts/CoordinatorLayout";

/** Talk, Messages (PSU redesign 11): the coordinator's message threads and role-aware group messaging FAB. */
export default function CoordinatorMessages() {
  return (
    <CoordinatorLayout title="Messages">
      <MessagesList role="coordinator" />
      <MessageFab role="coordinator" />
    </CoordinatorLayout>
  );
}
