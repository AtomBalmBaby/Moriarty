import { createRoot } from "react-dom/client"

import { MoriartyCanvas } from "./canvas"

const container = document.querySelector("#moriarty-canvas")
if (container) createRoot(container).render(<MoriartyCanvas />)
