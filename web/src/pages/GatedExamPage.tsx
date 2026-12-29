import { MobileGate } from "@/components/exam/MobileGate"
import { ExamPage } from "./ExamPage"

export function GatedExamPage() {
  return (
    <MobileGate>
      <ExamPage />
    </MobileGate>
  )
}
