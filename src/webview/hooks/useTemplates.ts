import { EVENT_NAME, WORKSPACE_STORAGE_KEY } from "../../common/constants"
import { emit, useServerState } from "../messaging"

export const useTemplates = () => 
{
  const { data: templates } = useServerState(EVENT_NAME.moriartyListTemplates)

  const saveTemplates = (selected: string[]) =>
    emit(EVENT_NAME.moriartySetWorkspaceContext, {
      key: WORKSPACE_STORAGE_KEY.selectedTemplates,
      value: selected
    })

  const editDefaultTemplates = () =>
    emit(EVENT_NAME.moriartyEditDefaultTemplates)

  return { templates, saveTemplates, editDefaultTemplates }
}
