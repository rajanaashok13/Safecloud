import mongoose from 'mongoose';

const auditHeadSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      default: 'global',
    },
    seq: {
      type: Number,
      required: true,
      default: 0,
    },
    hash: {
      type: String,
      required: true,
    },
  },
  {
    versionKey: false,
  }
);

const DELETE_METHODS = ['deleteOne', 'deleteMany', 'findOneAndDelete'];
for (const method of DELETE_METHODS) {
  auditHeadSchema.pre(method, { document: true, query: true }, function blockHeadDelete() {
    throw new Error(`AuditHead cannot be deleted: ${method} is not permitted.`);
  });
}

auditHeadSchema.statics.bulkWrite = async function blockBulkWrite() {
  throw new Error('AuditHead cannot be modified via bulkWrite.');
};

export const AuditHead =
  mongoose.models.AuditHead || mongoose.model('AuditHead', auditHeadSchema);
AuditHead.bulkWrite = auditHeadSchema.statics.bulkWrite;

export default AuditHead;
