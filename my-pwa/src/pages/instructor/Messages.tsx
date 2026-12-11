import MessageFab from "../../components/MessageFab";
import MessagesList from "../../components/MessagesList";
import InstructorLayout from "./InstructorLayout";

export default function InstructorMessages() {
  return (
    <InstructorLayout title="Messages" subtitle="Message your students or OJT coordinators">
      <MessagesList role="coordinator" />
      <MessageFab role="coordinator" />
    </InstructorLayout>
  );
}
