import mongoose from 'mongoose';

const auditLogSchema = new mongoose.Schema(
  {
    seq: {
      type: Number,
      required: true,
      unique: true,
      immutable: true,
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      immutable: true,
      index: true,
    },
    action: {
      type: String,
      required: true,
      immutable: true,
    },
    targetType: {
      type: String,
      required: true,
      default: 'auth',
      immutable: true,
    },
    documentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Document',
      default: null,
      immutable: true,
      index: true,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: () => ({}),
      immutable: true,
    },
    timestamp: {
      type: Date,
      required: true,
      immutable: true,
    },
    prevHash: {
      type: String,
      required: true,
      unique: true,
      immutable: true,
    },
    hash: {
      type: String,
      required: true,
      immutable: true,
    },
  },
  {
    versionKey: false,
    minimize: false,
  }
);

auditLogSchema.index({ documentId: 1, seq: -1 });
auditLogSchema.index({ actorId: 1, seq: -1 });

auditLogSchema.pre('save', function blockExistingSave() {
  if (!this.isNew) {
    throw new Error('AuditLog is append-only: existing entries cannot be modified.');
  }
});

auditLogSchema.pre('deleteOne', { document: true, query: true }, function blockDeleteOne() {
  throw new Error('AuditLog is append-only: deleteOne is not permitted.');
});

auditLogSchema.pre('updateOne', { document: true, query: true }, function blockUpdateOne() {
  throw new Error('AuditLog is append-only: updateOne is not permitted.');
});

const QUERY_MUTATION_METHODS = [
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'findOneAndReplace',
  'deleteMany',
  'findOneAndDelete',
];

for (const method of QUERY_MUTATION_METHODS) {
  auditLogSchema.pre(method, function blockMutation() {
    throw new Error(`AuditLog is append-only: ${method} is not permitted.`);
  });
}

auditLogSchema.pre('bulkWrite', function blockBulkWriteHook() {
  throw new Error('AuditLog is append-only: bulkWrite is not permitted.');
});

auditLogSchema.statics.bulkWrite = async function blockBulkWrite() {
  throw new Error('AuditLog is append-only: bulkWrite is not permitted.');
};

export const AuditLog =
  mongoose.models.AuditLog || mongoose.model('AuditLog', auditLogSchema);
AuditLog.bulkWrite = auditLogSchema.statics.bulkWrite;

export default AuditLog;
