import MessageFab from "../../components/MessageFab";
import MessagesList from "../../components/MessagesList";
import DirectorLayout from "../../layouts/DirectorLayout";

export default function DirectorMessages() {
  return (
    <DirectorLayout title="Messages">
      <MessagesList role="director" />
      <MessageFab role="director" />
    </DirectorLayout>
  );
}
