-- AlterTable
ALTER TABLE "AIPrediction" ADD COLUMN     "modelVersion" TEXT,
ADD COLUMN     "outOfTrainingRange" TEXT[] DEFAULT ARRAY[]::TEXT[];
