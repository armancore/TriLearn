const attachActorProfiles = async (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
  if (!req.user?.id || !req.user?.role) {
    return next()
  }

  try {
    if (req.user.role === 'INSTRUCTOR') {
      req.instructor = req.user.instructor || null
    } else if (req.user.role === 'STUDENT') {
      req.student = req.user.student || null
    } else if (req.user.role === 'COORDINATOR') {
      req.coordinator = req.user.coordinator || null

      // Coordinator scope is department-based. A coordinator with no
      // department (never assigned, or whose department was deleted) must not
      // fall through to the unscoped checks some services apply to admins.
      if (!String(req.coordinator?.department || '').trim()) {
        return res.status(403).json({ message: 'Coordinator department is not configured yet' })
      }
    } else if (req.user.role === 'GATEKEEPER') {
      req.gatekeeper = req.user.gatekeeper || { userId: req.user.id }
    }

    next()
  } catch (error) {
    next(error)
  }
}

module.exports = {
  attachActorProfiles
}
